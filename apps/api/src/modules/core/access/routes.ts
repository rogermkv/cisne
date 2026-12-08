// @ts-nocheck
import type { FastifyPluginAsync } from 'fastify'
import { prisma } from '../../../lib/prisma.js'
import { expirePastInvitations, getVisitorSeasonQuota } from '../visitors/quotas.js'
import { resolveFinancialResponsibleMemberId } from '../members/domain.js'
import { summarizeOverdueAnnualInstallments } from '../finance/status.js'
import { formatCardCode, normalizeCardBarcode, normalizeCardCode } from './card-code.js'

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
  // o leitor entrega o código de barras; quem digita, o número impresso
  const member = await prisma.member.findFirst({ where: { OR: [{ cardBarcode: cardCode }, { cardCode }] }, include: { ...memberInclude, person: true } })
  if (!member) return null
  const { person, ...rest } = member
  return { person: { ...person, member: rest }, method: 'PHYSICAL_CARD' as const }
}

const maskCpf = (cpf: string) => `${String(cpf).slice(0, 3)}.***.***-**`
const maskPhone = (phone?: string | null) => phone ? `(**) *****-${phone.slice(-4)}` : null
// Datas do filtro em horário local do servidor (America/Sao_Paulo), não em UTC.
const localDay = (value: unknown, end = false) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T${end ? '23:59:59.999' : '00:00:00'}`) : null
const todayLocal = () => new Date().toLocaleDateString('sv-SE')
const isDependent = (member: any) => Boolean(member.category?.isDependent || member.category?.requiresHolder)

async function memberVerdict(person: any, method: string) {
  const member = person.member; const dependent = isDependent(member)
  const overdueInstallments = member.status === 'ACTIVE' ? await overdueInstallmentsFor(member.id) : []
  const allowed = member.status === 'ACTIVE' && overdueInstallments.length === 0
  return { person: { id: person.id, fullName: person.fullName, photoPath: person.photoPath, cpf: maskCpf(person.cpf) }, subject: { type: dependent ? 'Dependente' : 'Sócio', status: member.status, category: member.category.name, holderName: dependent ? member.titular?.person.fullName : undefined, memberId: member.id, registrationNumber: member.registrationNumber, cardCode: formatCardCode(member.cardCode) || null }, method, allowed, accessBlock: overdueInstallments.length ? { reason: 'OVERDUE_INSTALLMENTS', count: overdueInstallments.length, installments: overdueInstallments } : null }
}

// Mostra o que foi lido: sem isso não dá para saber se o leitor errou ou se a carteirinha não está cadastrada.
function notFound(body: any) {
  const raw = String(body?.credential ?? body?.credentialToken ?? '').trim()
  const code = normalizeCardCode(raw)
  if (code && /^\d{10,14}$/.test(raw)) return { message: `Código de barras ${raw} não está vinculado a nenhum sócio. Cadastre-o na ficha do sócio (campo "Código de barras").`, code: 'BARCODE_NOT_FOUND', read: raw }
  if (code && /^[\d.\-\s]+$/.test(raw)) return { message: `Carteirinha ${formatCardCode(code)} não está cadastrada em nenhum sócio.`, code: 'CARD_NOT_FOUND', read: raw }
  return { message: `Código lido não corresponde a nenhuma carteirinha: ${raw.slice(0, 40)}`, code: 'CREDENTIAL_NOT_FOUND', read: raw.slice(0, 40) }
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
    if (!resolved) return reply.code(404).send(notFound(request.body))
    if (!resolved.person.member) return reply.code(403).send({ message: 'Pessoa não autorizada.' })
    return memberVerdict(resolved.person, resolved.method)
  })
  app.post('/access/validate-member', { preHandler: app.requirePermission('access.view') }, async (request: any, reply) => {
    const member = await prisma.member.findUnique({ where: { id: String(request.body?.memberId || '') }, include: { ...memberInclude, person: true } })
    if (!member) return reply.code(404).send({ message: 'Sócio não encontrado.' })
    const { person, ...rest } = member
    return memberVerdict({ ...person, member: rest }, 'MANUAL')
  })
  // Sócio sem carteirinha: nome, CPF, telefone, matrícula ou número da carteirinha. CPF e telefone voltam mascarados.
  app.get('/access/members/search', { preHandler: app.requirePermission('access.view') }, async (request: any) => {
    const q = String(request.query?.q || '').trim(); if (q.length < 2) return []
    const digits = q.replace(/\D/g, '')
    const or: any[] = [{ person: { fullName: { contains: q, mode: 'insensitive' } } }]
    if (digits.length >= 3) or.push({ person: { cpf: { contains: digits } } }, { person: { phone: { contains: digits } } }, { registrationNumber: { contains: digits } }, { cardCode: { contains: digits } }, { cardBarcode: { contains: digits } })
    const rows = await prisma.member.findMany({ where: { OR: or, status: { not: 'TERMINATED' } }, include: { person: true, category: true, titular: { include: { person: true } } }, orderBy: { person: { fullName: 'asc' } }, take: 30 })
    return rows.map((m: any) => ({ memberId: m.id, fullName: m.person.fullName, cpf: maskCpf(m.person.cpf), phone: maskPhone(m.person.phone), type: isDependent(m) ? 'Dependente' : 'Sócio', category: m.category.name, holderName: isDependent(m) ? m.titular?.person.fullName : undefined, status: m.status, registrationNumber: m.registrationNumber, cardCode: formatCardCode(m.cardCode) || null, hasPhoto: Boolean(m.person.photoAssetId || m.person.photoPath) }))
  })
  // Onde é a festa: reservas do dia por espaço, com o titular. Sem valores.
  app.get('/access/reservations', { preHandler: app.requirePermission('access.view') }, async (request: any) => {
    const date = typeof request.query?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(request.query.date) ? request.query.date : todayLocal()
    const q = String(request.query?.q || '').trim()
    const name = { contains: q, mode: 'insensitive' as const }
    const rows = await prisma.reservation.findMany({ where: { reservationDate: new Date(`${date}T00:00:00.000Z`), status: { in: ['REQUESTED', 'APPROVED', 'COMPLETED'] }, ...(q ? { OR: [{ member: { person: { fullName: name } } }, { member: { titular: { person: { fullName: name } } } }, { space: { name } }] } : {}) }, include: { space: true, member: { include: { person: true, titular: { include: { person: true } } } } }, orderBy: [{ startTime: 'asc' }, { createdAt: 'asc' }] })
    const reservations = rows.map((r: any) => ({ id: r.id, spaceId: r.spaceId, space: r.space.name, spaceDescription: r.space.description, startTime: r.startTime, endTime: r.endTime, status: r.status, reservedBy: r.member.person.fullName, holderName: r.member.titular?.person.fullName || r.member.person.fullName }))
    // Todos os espaços ativos do dia, livres ou reservados (sem busca); com busca, só os que têm reserva encontrada ou nome parecido.
    const spaces = await prisma.reservableSpace.findMany({ where: { OR: [{ active: true }, { id: { in: reservations.map(r => r.spaceId) } }] }, select: { id: true, name: true, description: true }, orderBy: { name: 'asc' } })
    const spaceList = spaces.map(s => ({ ...s, reservations: reservations.filter(r => r.spaceId === s.id) })).filter(s => !q || s.reservations.length || s.name.toLowerCase().includes(q.toLowerCase()))
    return { date, reservations, spaces: spaceList }
  })
  app.get('/access/today', { preHandler: app.requirePermission('access.view') }, async () => {
    const start = new Date(new Date().setHours(0, 0, 0, 0)); const end = new Date(new Date().setHours(23, 59, 59, 999))
    const events = await prisma.clubEvent.findMany({ where: { active: true, startDateTime: { lte: end }, OR: [{ endDateTime: { gte: start } }, { endDateTime: null, startDateTime: { gte: start } }] }, select: { id: true, title: true, location: true, startDateTime: true, endDateTime: true }, orderBy: { startDateTime: 'asc' } })
    return { date: todayLocal(), events }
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
    const body = request.body || {}; const accessPoint = await point(); let person: any; let invitation: any; let method: 'QR_CODE' | 'PHYSICAL_CARD' | 'CPF_SEARCH' | 'MANUAL' = 'CPF_SEARCH'
    if (body.credential || body.credentialToken) { const resolved = await resolveCredential(body); if (!resolved) return reply.code(404).send(notFound(body)); person = resolved.person; method = resolved.method; if (!person.member) return reply.code(403).send({ message: 'Pessoa não autorizada.' }); if (person.member?.status !== 'ACTIVE') return reply.code(403).send({ message: 'Pessoa não autorizada.' }); const overdueInstallments = await overdueInstallmentsFor(person.member.id); if (overdueInstallments.length) return reply.code(403).send({ message: `Entrada bloqueada: ${overdueInstallments.length} parcela(s) de anuidade em atraso.`, code: 'OVERDUE_INSTALLMENTS', overdueInstallments }) }
    else if (body.memberId) { const member = await prisma.member.findUnique({ where: { id: String(body.memberId) }, include: { person: true } }); if (!member) return reply.code(404).send({ message: 'Sócio não encontrado.' }); if (member.status !== 'ACTIVE') return reply.code(403).send({ message: 'Pessoa não autorizada.' }); const overdueInstallments = await overdueInstallmentsFor(member.id); if (overdueInstallments.length) return reply.code(403).send({ message: `Entrada bloqueada: ${overdueInstallments.length} parcela(s) de anuidade em atraso.`, code: 'OVERDUE_INSTALLMENTS', overdueInstallments }); const { person: memberPerson, ...memberRest } = member; person = { ...memberPerson, member: memberRest }; method = 'MANUAL' }
    else { const cpf = String(body.cpf || '').replace(/\D/g, ''); const visitor = await prisma.visitor.findFirst({ where: { person: { cpf } }, include: { person: true } }); if (!visitor) return reply.code(404).send({ message: 'Visitante não cadastrado.' }); if (visitor.blocked) return reply.code(403).send({ message: 'Visitante bloqueado.' }); if (!visitor.active) return reply.code(403).send({ message: 'Visitante inativo.' }); person = visitor.person; invitation = await prisma.visitorInvitation.findFirst({ where: { visitorId: visitor.id, status: 'SCHEDULED' }, orderBy: { createdAt: 'asc' } }); if (!invitation) return reply.code(403).send({ message: 'Este visitante não possui convite válido.' }) }
    const recent = await prisma.accessEvent.findFirst({ where: { personId: person.id, type: 'ENTRY', occurredAt: { gte: new Date(Date.now() - 10000) } } }); if (recent) return reply.code(409).send({ message: 'Entrada já registrada recentemente.', event: recent }); const now = new Date()
    try { const event = await prisma.$transaction(async tx => { let locked: any = null; if (invitation) { await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${invitation.id}, 0))`; locked = await tx.visitorInvitation.findUnique({ where: { id: invitation.id } }); if (!locked || locked.status !== 'SCHEDULED') { const e: any = new Error('Este convite já foi utilizado.'); e.statusCode = 409; throw e } const seasonQuota = await getVisitorSeasonQuota(locked.visitorId, now, tx, locked.id); if (seasonQuota.available <= 0) { const e: any = new Error(`Este visitante atingiu a quota de ${seasonQuota.limit} entradas na temporada ${seasonQuota.season}.`); e.statusCode = 409; throw e } } const created = await tx.accessEvent.create({ data: { personId: person.id, accessPointId: accessPoint.id, type: 'ENTRY', method, invitationId: locked?.id, registeredByUserId: request.authUser!.id }, include: { person: true, accessPoint: true } }); if (locked) await tx.visitorInvitation.update({ where: { id: locked.id }, data: { status: 'USED', usedAt: now } }); return created }); return { message: 'ENTRADA REGISTRADA', event } } catch (e: any) { return reply.code(e.statusCode || 500).send({ message: e.message || 'Não foi possível registrar a entrada.' }) }
  })
  app.post('/access/check-out', { preHandler: app.requirePermission('access.manage') }, async (request: any) => { const person = await prisma.person.findUniqueOrThrow({ where: { id: request.body.personId } }); const accessPoint = await point(); return prisma.accessEvent.create({ data: { personId: person.id, accessPointId: accessPoint.id, type: 'EXIT', method: 'MANUAL', registeredByUserId: request.authUser!.id }, include: { person: true, accessPoint: true } }) })
  app.get('/access/events', { preHandler: app.requirePermission('access.view') }, async (request: any) => {
    const from = localDay(request.query?.from) || new Date(new Date().setHours(0, 0, 0, 0)); const to = localDay(request.query?.to, true) || new Date(); const q = request.query?.q?.trim(); const digits = q?.replace(/\D/g, '')
    const rows = await prisma.accessEvent.findMany({ where: { type: 'ENTRY', occurredAt: { gte: from, lte: to }, ...(q ? { person: { OR: [{ fullName: { contains: q, mode: 'insensitive' } }, ...(digits ? [{ cpf: { contains: digits } }] : [])] } } : {}) }, include: { person: { include: { member: { include: { category: true } } } }, accessPoint: true, registeredBy: { include: { person: true } } }, orderBy: { occurredAt: 'desc' }, take: 500 })
    if (request.authUser?.activeRole !== 'PORTARIA') return rows
    return rows.map((row: any) => ({ ...row, person: { ...row.person, cpf: maskCpf(row.person.cpf), phone: null, email: null, birthDate: null }, registeredBy: row.registeredBy ? { person: { fullName: row.registeredBy.person.fullName } } : null }))
  })
  app.get('/access/stats', { preHandler: app.requirePermission('access.view') }, async (request: any) => {
    const now = new Date(); const start = localDay(request.query?.from) || new Date(new Date().setHours(0, 0, 0, 0)); const end = localDay(request.query?.to, true) || now
    const rows = await prisma.accessEvent.findMany({ where: { type: 'ENTRY', occurredAt: { gte: start, lte: end } }, include: { person: { include: { member: { include: { category: true } }, visitor: true } } } })
    const byDay = new Map<string, number>(); const byHour = Array.from({ length: 24 }, () => 0); const byMethod: Record<string, number> = {}
    for (const row of rows) { const at = new Date(row.occurredAt); const day = at.toLocaleDateString('sv-SE'); byDay.set(day, (byDay.get(day) || 0) + 1); byHour[at.getHours()] += 1; byMethod[row.method] = (byMethod[row.method] || 0) + 1 }
    const period = (days: number) => rows.filter(r => new Date(r.occurredAt) >= new Date(now.getTime() - days * 86400000)).length
    const members = rows.filter(r => r.person.member).length
    return { entries: rows.length, members, visitors: rows.length - members, uniquePeople: new Set(rows.map(r => r.personId)).size, today: period(1), last2Days: period(2), last7Days: period(7), byDay: [...byDay].map(([date, total]) => ({ date, total })), byHour: byHour.map((total, hour) => ({ hour, total })), byMethod, peakHours: byHour.map((total, hour) => [hour, total] as [number, number]).filter(([, total]) => total > 0).sort((a, b) => b[1] - a[1]).slice(0, 3) }
  })
}
