// @ts-nocheck
import type { FastifyPluginAsync } from 'fastify'
import { prisma } from '../../../lib/prisma.js'
import { expirePastInvitations, getVisitorSeasonQuota } from '../visitors/quotas.js'
import { resolveFinancialResponsibleMemberId } from '../members/domain.js'
import { summarizeOverdueAnnualInstallments } from '../finance/status.js'
import { formatCardCode, normalizeCardCode } from './card-code.js'

const point = () => prisma.accessPoint.findFirstOrThrow({ where: { active: true } })
const memberInclude = { category: true, titular: { include: { person: true } } }

// Aceita o QR do app (credentialToken) ou o número da carteirinha física (cardCode).
async function resolveCredential(body: any) {
  const raw = String(body?.credential ?? body?.credentialToken ?? '').trim()
  if (!raw) return null
  const byToken = await prisma.person.findUnique({ where: { credentialToken: raw }, include: { member: { include: memberInclude } } })
  if (byToken) return { person: byToken, method: 'QR_CODE' as const }
  const cardCode = normalizeCardCode(raw)
  if (!cardCode) return null
  const member = await prisma.member.findUnique({ where: { cardCode }, include: { ...memberInclude, person: true } })
  if (!member) return null
  const { person, ...rest } = member
  return { person: { ...person, member: rest }, method: 'PHYSICAL_CARD' as const }
}

async function overdueInstallmentsFor(memberId: string) {
  const responsibleMemberId = await resolveFinancialResponsibleMemberId(memberId)
  if (!responsibleMemberId) return []
  const charges = await prisma.financialCharge.findMany({
    where: { responsibleMemberId, type: 'ANNUAL_FEE', annualEnrollmentId: { not: null }, installmentNumber: { not: null }, status: { not: 'CANCELLED' } },
    include: { payments: true, responsibleMember: { include: { person: true } } },
  })
  return summarizeOverdueAnnualInstallments(charges).flatMap((account: any) => account.installments)
}

export const accessRoutes: FastifyPluginAsync = async app => {
  app.post('/access/validate-credential', { preHandler: app.requirePermission('access.view') }, async (request: any, reply) => {
    const resolved = await resolveCredential(request.body)
    if (!resolved) return reply.code(404).send({ message: 'Carteirinha ou credencial não encontrada.' }); const person = resolved.person; const member = person.member
    if (!member) return reply.code(403).send({ message: 'Pessoa não autorizada.' }); const dependent = member.category.isDependent || member.category.requiresHolder
    const overdueInstallments = member.status === 'ACTIVE' ? await overdueInstallmentsFor(member.id) : []
    const allowed = member.status === 'ACTIVE' && overdueInstallments.length === 0
    return { person: { id: person.id, fullName: person.fullName, photoPath: person.photoPath, cpf: `${person.cpf.slice(0, 3)}.***.***-**` }, subject: { type: dependent ? 'Dependente' : 'Sócio', status: member.status, category: member.category.name, holderName: dependent ? member.titular?.person.fullName : undefined, memberId: member.id, registrationNumber: member.registrationNumber, cardCode: formatCardCode(member.cardCode) || null }, method: resolved.method, allowed, accessBlock: overdueInstallments.length ? { reason: 'OVERDUE_INSTALLMENTS', count: overdueInstallments.length, installments: overdueInstallments } : null }
  })
  app.get('/access/visitor/search', { preHandler: app.requirePermission('access.view') }, async (request: any) => { const q = String(request.query?.q || '').trim(); const digits = q.replace(/\D/g, ''); if (!q) return []; return prisma.visitor.findMany({ where: { OR: [{ person: { fullName: { contains: q, mode: 'insensitive' } } }, ...(digits ? [{ person: { cpf: { contains: digits } } }] : [])] }, include: { person: true }, take: 20, orderBy: { person: { fullName: 'asc' } } }) })
  app.get('/access/visitor/:cpf', { preHandler: app.requirePermission('access.view') }, async (request: any, reply) => {
    await expirePastInvitations()
    const cpf = String(request.params.cpf).replace(/\D/g, ''); const visitor = await prisma.visitor.findFirst({ where: { person: { cpf } }, include: { person: true, invitations: { include: { sponsorMember: { include: { person: true, category: true } } }, orderBy: { createdAt: 'desc' } } } })
    if (!visitor) return reply.code(404).send({ message: 'Visitante não cadastrado.' }); const valid = visitor.invitations.find(i => i.status === 'SCHEDULED'); const settings = await prisma.clubSetting.findFirstOrThrow()
    const seasonQuota = await getVisitorSeasonQuota(visitor.id, new Date(), prisma, valid?.id || null)
    return { visitor: { id: visitor.id, person: { fullName: visitor.person.fullName, cpf: `${cpf.slice(0, 3)}.***.***-**`, phone: visitor.person.phone, city: visitor.person.city }, blocked: visitor.blocked, active: visitor.active }, invitations: valid ? [valid] : [], history: visitor.invitations, annualLimit: settings.visitorAnnualLimit, seasonQuota, sponsor: valid?.sponsorMember?.person?.fullName, authorized: Boolean(valid && seasonQuota.available > 0 && !visitor.blocked && visitor.active) }
  })
  app.post('/access/check-in', { preHandler: app.requirePermission('access.manage') }, async (request: any, reply) => {
    await expirePastInvitations()
    const body = request.body || {}; const accessPoint = await point(); let person: any; let invitation: any; let method: 'QR_CODE' | 'PHYSICAL_CARD' | 'CPF_SEARCH' = 'CPF_SEARCH'
    if (body.credential || body.credentialToken) { const resolved = await resolveCredential(body); if (!resolved) return reply.code(404).send({ message: 'Carteirinha ou credencial não encontrada.' }); person = resolved.person; method = resolved.method; if (!person.member) return reply.code(403).send({ message: 'Pessoa não autorizada.' }); if (person.member?.status !== 'ACTIVE') return reply.code(403).send({ message: 'Pessoa não autorizada.' }); const overdueInstallments = await overdueInstallmentsFor(person.member.id); if (overdueInstallments.length) return reply.code(403).send({ message: `Entrada bloqueada: ${overdueInstallments.length} parcela(s) de anuidade em atraso.`, code: 'OVERDUE_INSTALLMENTS', overdueInstallments }) }
    else { const cpf = String(body.cpf || '').replace(/\D/g, ''); const visitor = await prisma.visitor.findFirst({ where: { person: { cpf } }, include: { person: true } }); if (!visitor) return reply.code(404).send({ message: 'Visitante não cadastrado.' }); if (visitor.blocked) return reply.code(403).send({ message: 'Visitante bloqueado.' }); if (!visitor.active) return reply.code(403).send({ message: 'Visitante inativo.' }); person = visitor.person; invitation = await prisma.visitorInvitation.findFirst({ where: { visitorId: visitor.id, status: 'SCHEDULED' }, orderBy: { createdAt: 'asc' } }); if (!invitation) return reply.code(403).send({ message: 'Este visitante não possui convite válido.' }) }
    const recent = await prisma.accessEvent.findFirst({ where: { personId: person.id, type: 'ENTRY', occurredAt: { gte: new Date(Date.now() - 10000) } } }); if (recent) return reply.code(409).send({ message: 'Entrada já registrada recentemente.', event: recent }); const now = new Date()
    try { const event = await prisma.$transaction(async tx => { let locked: any = null; if (invitation) { await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${invitation.id}, 0))`; locked = await tx.visitorInvitation.findUnique({ where: { id: invitation.id } }); if (!locked || locked.status !== 'SCHEDULED') { const e: any = new Error('Este convite já foi utilizado.'); e.statusCode = 409; throw e } const seasonQuota = await getVisitorSeasonQuota(locked.visitorId, now, tx, locked.id); if (seasonQuota.available <= 0) { const e: any = new Error(`Este visitante atingiu a quota de ${seasonQuota.limit} entradas na temporada ${seasonQuota.season}.`); e.statusCode = 409; throw e } } const created = await tx.accessEvent.create({ data: { personId: person.id, accessPointId: accessPoint.id, type: 'ENTRY', method, invitationId: locked?.id, registeredByUserId: request.authUser!.id }, include: { person: true, accessPoint: true } }); if (locked) await tx.visitorInvitation.update({ where: { id: locked.id }, data: { status: 'USED', usedAt: now } }); return created }); return { message: 'ENTRADA REGISTRADA', event } } catch (e: any) { return reply.code(e.statusCode || 500).send({ message: e.message || 'Não foi possível registrar a entrada.' }) }
  })
  app.post('/access/check-out', { preHandler: app.requirePermission('access.manage') }, async (request: any) => { const person = await prisma.person.findUniqueOrThrow({ where: { id: request.body.personId } }); const accessPoint = await point(); return prisma.accessEvent.create({ data: { personId: person.id, accessPointId: accessPoint.id, type: 'EXIT', method: 'MANUAL', registeredByUserId: request.authUser!.id }, include: { person: true, accessPoint: true } }) })
  app.get('/access/events', { preHandler: app.requirePermission('access.view') }, async (request: any) => { const from = request.query?.from ? new Date(request.query.from) : new Date(new Date().setHours(0, 0, 0, 0)); const to = request.query?.to ? new Date(`${request.query.to}T23:59:59.999Z`) : new Date(); const q = request.query?.q?.trim(); return prisma.accessEvent.findMany({ where: { type: 'ENTRY', occurredAt: { gte: from, lte: to }, ...(q ? { person: { OR: [{ fullName: { contains: q, mode: 'insensitive' } }, { cpf: { contains: q.replace(/\D/g, '') } }] } } : {}) }, include: { person: { include: { member: { include: { category: true } } } }, accessPoint: true, registeredBy: { include: { person: true } } }, orderBy: { occurredAt: 'desc' }, take: 500 }) })
  app.get('/access/stats', { preHandler: app.requirePermission('access.view') }, async (request: any) => { const now = new Date(); const start = request.query?.from ? new Date(request.query.from) : new Date(new Date().setHours(0, 0, 0, 0)); const end = request.query?.to ? new Date(`${request.query.to}T23:59:59.999Z`) : now; const rows = await prisma.accessEvent.findMany({ where: { type: 'ENTRY', occurredAt: { gte: start, lte: end } }, include: { person: { include: { member: { include: { category: true } }, visitor: true } } } }); const byDay = new Map<string, number>(); for (const row of rows) { const day = new Date(row.occurredAt).toISOString().slice(0, 10); byDay.set(day, (byDay.get(day) || 0) + 1) }; const period = (days: number) => rows.filter(r => new Date(r.occurredAt) >= new Date(now.getTime() - days * 86400000)).length; return { entries: rows.length, uniquePeople: new Set(rows.map(r => r.personId)).size, today: period(1), last2Days: period(2), last7Days: period(7), byDay: [...byDay].map(([date, total]) => ({ date, total })), peakHours: Object.entries(rows.reduce((a: any, r) => { const h = new Date(r.occurredAt).getHours(); a[h] = (a[h] || 0) + 1; return a }, {})).sort((a: any, b: any) => b[1] - a[1]).slice(0, 3) } })
}
