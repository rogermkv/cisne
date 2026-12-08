// @ts-nocheck
import type { FastifyPluginAsync } from 'fastify'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { imageSize } from 'image-size'
import { prisma } from '../../../lib/prisma.js'
import { hashPassword } from '../auth/password.js'
import { normalizeCpf, normalizePhone } from '../auth/normalization.js'
import { personPhotosDirectory, personPhotoPath } from '../../../config/storage.js'
import { createMediaService, requireMediaStorage } from '../../media/runtime.js'
import { normalizeCardBarcode, normalizeCardCode } from '../access/card-code.js'

const statuses = ['ACTIVE', 'INACTIVE', 'SUSPENDED', 'TERMINATED']
const date = (value: unknown) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const parsed = new Date(value + 'T00:00:00.000Z')
  return parsed.toISOString().slice(0, 10) === value ? parsed : null
}
const maskCpf = (cpf: string) => cpf.slice(0, 3) + '.' + cpf.slice(3, 6) + '.' + cpf.slice(6, 9) + '-' + cpf.slice(9)
const errorFor = (field: string, message: string) => ({ field, message })
const initialPassword = (value: Date) => {
  const parts = value.toISOString().slice(0, 10).split('-')
  return parts[2] + parts[1] + parts[0]
}
const annualCharge = { where: { type: 'ANNUAL_FEE', status: { in: ['PENDING', 'OVERDUE'] } }, orderBy: { dueDate: 'asc' }, take: 1 }
const include = {
  person: { include: { photoAsset: true, user: { select: { id: true, active: true, lastLoginAt: true } }, accessEvents: { where: { type: 'ENTRY' }, orderBy: { occurredAt: 'desc' }, take: 1 } } },
  category: true,
  titular: { include: { person: true, category: true, responsibleCharges: annualCharge } },
  dependentes: { include: { person: { include: { photoAsset: true, accessEvents: { where: { type: 'ENTRY' }, orderBy: { occurredAt: 'desc' }, take: 1 } } }, category: true } },
  charges: { where: { status: { in: ['PENDING', 'OVERDUE'] } }, orderBy: { dueDate: 'asc' }, take: 1 },
  responsibleCharges: annualCharge,
}
const view = (member: any) => ({
  ...member,
  person: { ...member.person, photoAsset: undefined, cpf: maskCpf(member.person.cpf), birthDate: member.person.birthDate?.toISOString().slice(0, 10) ?? null },
  admissionDate: member.admissionDate.toISOString().slice(0, 10),
  access: member.person.user ? { active: member.person.user.active, lastLoginAt: member.person.user.lastLoginAt } : null,
  annualDueDate: (member.category.isDependent || member.category.requiresHolder ? member.titular?.responsibleCharges?.[0] : member.responsibleCharges?.[0])?.dueDate ?? null,
  financialResponsible: member.category.isDependent || member.category.requiresHolder ? member.titular ? { id: member.titular.id, name: member.titular.person.fullName } : null : { id: member.id, name: member.person.fullName },
  dependents: (member.dependentes ?? []).map((item: any) => ({ ...item, person: { ...item.person, photoAsset: undefined, cpf: maskCpf(item.person.cpf), birthDate: item.person.birthDate?.toISOString().slice(0, 10) ?? null } })),
})
export async function canViewMemberPhoto(authUser: any, member: any): Promise<boolean> {
  if (!authUser) return false
  if (authUser.permissions?.includes('members.view')) return true
  if (authUser.activeRole !== 'SOCIO' && authUser.permissions?.includes('access.view')) return true
  if (authUser.personId === member.personId) return true
  const viewer = await prisma.member.findUnique({ where: { personId: authUser.personId }, select: { id: true, titularMemberId: true } })
  if (!viewer) return false
  const familyTitularId = viewer.titularMemberId || viewer.id
  return member.id === familyTitularId || member.titularMemberId === familyTitularId
}
// Número da carteirinha física: undefined = não mexer; '' = remover; inválido/duplicado = erro de campo.
async function cardCodeFrom(b: any, currentId?: string): Promise<{ value?: string | null; error?: any; status?: number }> {
  if (!b || !('cardCode' in b)) return {}
  if (!String(b.cardCode ?? '').trim()) return { value: null }
  const value = normalizeCardCode(b.cardCode)
  if (!value) return { status: 400, error: errorFor('cardCode', 'Número da carteirinha inválido.') }
  const owner = await prisma.member.findFirst({ where: { cardCode: value, ...(currentId ? { NOT: { id: currentId } } : {}) }, select: { person: { select: { fullName: true } } } })
  if (owner) return { status: 409, error: errorFor('cardCode', `Esta carteirinha já pertence a ${owner.person.fullName}.`) }
  return { value }
}
async function cardBarcodeFrom(b: any, currentId?: string): Promise<{ value?: string | null; error?: any; status?: number }> {
  if (!b || !('cardBarcode' in b)) return {}
  if (!String(b.cardBarcode ?? '').trim()) return { value: null }
  const value = normalizeCardBarcode(b.cardBarcode)
  if (!value) return { status: 400, error: errorFor('cardBarcode', 'Código de barras inválido (só números, 6 a 20 dígitos).') }
  const owner = await prisma.member.findFirst({ where: { cardBarcode: value, ...(currentId ? { NOT: { id: currentId } } : {}) }, select: { person: { select: { fullName: true } } } })
  if (owner) return { status: 409, error: errorFor('cardBarcode', `Este código de barras já pertence a ${owner.person.fullName}.`) }
  return { value }
}
async function hierarchy(categoryId: string, holderId: string | null, relationship: string | null, currentId?: string) {
  const category = await prisma.memberCategory.findUnique({ where: { id: categoryId } })
  if (!category) return 'Selecione um tipo de sócio.'
  const dependent = category.isDependent || category.requiresHolder
  if (dependent && !holderId) return 'Selecione o sócio titular.'
  if (dependent && !relationship?.trim()) return 'Informe o parentesco.'
  if (!dependent && holderId) return 'Somente modalidades dependentes podem possuir titular.'
  if (!holderId) return null
  if (holderId === currentId) return 'Um associado não pode ser titular de si mesmo.'
  const holder = await prisma.member.findUnique({ where: { id: holderId }, include: { category: true } })
  return !holder || holder.category.isDependent || holder.category.requiresHolder ? 'O titular selecionado deve ser um associado titular.' : null
}
async function ensureUser(personId: string, birthDate: Date) {
  const user = await prisma.user.upsert({ where: { personId }, update: {}, create: { personId, passwordHash: await hashPassword(initialPassword(birthDate)), mustChangePassword: true } })
  const role = await prisma.role.findUnique({ where: { name: 'SOCIO' } })
  if (role) await prisma.userRole.upsert({ where: { userId_roleId: { userId: user.id, roleId: role.id } }, update: {}, create: { userId: user.id, roleId: role.id } })
  return user
}
// Legacy upload implementation retained only as a rollback reference; it is not registered as a route.
async function legacyUploadForRollback(request: any, reply: any) {
  const member = await prisma.member.findUnique({ where: { id: request.params.id } })
  if (!member) return reply.code(404).send({ message: 'Associado não encontrado.' })
  const part = await request.file().catch(() => null)
  if (!part) return reply.code(400).send({ message: 'Arquivo de foto obrigatório.' })
  const ext = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' } as any)[part.mimetype]
  if (!ext) return reply.code(400).send({ message: 'Formato inválido. Use JPG, PNG ou WEBP.' })
  const buffer = await part.toBuffer()
  let dimensions: { width?: number; height?: number; type?: string }
  try { dimensions = imageSize(buffer) } catch { return reply.code(400).send({ message: 'Arquivo de imagem inválido ou corrompido.' }) }
  const detectedExt = ({ jpg: 'jpg', png: 'png', webp: 'webp' } as any)[dimensions.type || '']
  if (!detectedExt || detectedExt !== ext || !dimensions.width || !dimensions.height) return reply.code(400).send({ message: 'O conteúdo da imagem não corresponde ao formato informado.' })
  if (dimensions.width * 4 !== dimensions.height * 3) return reply.code(400).send({ message: 'A foto deve estar obrigatoriamente na proporção 3:4.' })
  if (buffer.length > 5 * 1024 * 1024) return reply.code(413).send({ message: 'A foto deve ter no máximo 5 MB.' })
  await fs.mkdir(personPhotosDirectory, { recursive: true })
  const file = crypto.randomUUID() + '.' + ext
  await fs.writeFile(personPhotoPath(file), buffer)
  const current = await prisma.person.findUnique({ where: { id: member.personId }, select: { photoPath: true } })
  await prisma.person.update({ where: { id: member.personId }, data: { photoPath: '/uploads/person-photos/' + file } })
  if (current?.photoPath) await fs.rm(personPhotoPath(path.basename(current.photoPath)), { force: true })
  return view(await prisma.member.findUniqueOrThrow({ where: { id: member.id }, include }))
}

async function deleteCreatedMemberAsset(storageKey: string, assetId: string) {
  await requireMediaStorage().delete(storageKey).catch(() => undefined)
  await prisma.mediaAsset.delete({ where: { id: assetId } }).catch(() => undefined)
}

async function modernPhoto(request: any, reply: any) {
  const member = await prisma.member.findUnique({ where: { id: request.params.id } })
  if (!member) return reply.code(404).send({ message: 'Associado não encontrado.' })
  const part = await request.file().catch(() => null)
  if (!part) return reply.code(400).send({ message: 'Arquivo de foto obrigatório.' })
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(part.mimetype)) return reply.code(400).send({ message: 'Formato inválido. Use JPG, PNG ou WEBP.' })
  let asset: any
  try {
    const runtime = createMediaService()
    asset = await runtime.service.createProcessedMemberImage({ bytes: await part.toBuffer(), requestedMimeType: part.mimetype, visibility: 'PRIVATE', purpose: 'MEMBER_PHOTO', ownerId: member.personId, originalName: part.filename || null, createdByUserId: request.authUser?.id || null })
    const current = await prisma.person.findUnique({ where: { id: member.personId }, select: { photoAssetId: true } })
    await prisma.$transaction(tx => tx.person.update({ where: { id: member.personId }, data: { photoAssetId: asset.id, photoPath: '/uploads/person-photos/' + crypto.randomUUID() + '.jpg' } }))
    if (current?.photoAssetId) await prisma.mediaAsset.update({ where: { id: current.photoAssetId }, data: { deletedAt: new Date() } }).catch(() => undefined)
  } catch (error: any) {
    if (asset) await deleteCreatedMemberAsset(asset.storageKey, asset.id)
    return reply.code(error.message?.includes('5 MB') ? 413 : 400).send({ message: error.message || 'Não foi possível processar a foto.' })
  }
  return view(await prisma.member.findUniqueOrThrow({ where: { id: member.id }, include }))
}

export async function serveModernOrLegacyMemberPhoto(request: any, reply: any, memberId: string) {
  const member = await prisma.member.findUnique({ where: { id: memberId }, include: { person: { include: { photoAsset: true } } } })
  if (!member || !(await canViewMemberPhoto(request.authUser, member))) return reply.code(404).send({ message: 'Imagem não encontrada.' })
  const asset = member.person.photoAsset
  try {
    if (asset && !asset.deletedAt && asset.visibility === 'PRIVATE' && asset.purpose === 'MEMBER_PHOTO') return reply.type(asset.mimeType).header('Cache-Control', 'private, no-store').send(await requireMediaStorage().read(asset.storageKey))
    if (!member.person.photoPath) return reply.code(404).send({ message: 'Imagem não encontrada.' })
    const file = path.basename(member.person.photoPath)
    const ext = path.extname(file).toLowerCase()
    return reply.type(ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg').header('Cache-Control', 'private, no-store').send(await fs.readFile(personPhotoPath(file)))
  } catch { return reply.code(404).send({ message: 'Imagem não encontrada.' }) }
}

export const memberRoutes: FastifyPluginAsync = async (app) => {
  app.get('/members/categories', { preHandler: app.requirePermission('members.view') }, async () => prisma.memberCategory.findMany({ where: { active: true }, orderBy: { name: 'asc' } }))
  app.get('/member-categories', { preHandler: app.requirePermission('members.view') }, async () => prisma.memberCategory.findMany({ orderBy: { name: 'asc' } }))
  const categoryData = (body: any) => {
    if (typeof body?.name !== 'string' || !body.name.trim() || body.name.trim().length > 100) return null
    if (body.description != null && (typeof body.description !== 'string' || body.description.length > 1000)) return null
    const annualFeeAmount = body.annualFeeAmount == null || body.annualFeeAmount === '' ? null : Number(body.annualFeeAmount)
    if (annualFeeAmount !== null && (!Number.isFinite(annualFeeAmount) || annualFeeAmount < 0)) return null
    return { name: body.name.trim(), description: body.description?.trim() || null, annualFeeAmount, active: body.active !== false, isDependent: Boolean(body.isDependent), requiresHolder: Boolean(body.isDependent || body.requiresHolder) }
  }
  app.post('/member-categories', { preHandler: app.requirePermission('users.manage') }, async (request: any, reply) => {
    const data = categoryData(request.body)
    if (!data) return reply.code(400).send({ message: 'Informe nome, descrição e valor anual válidos.' })
    try { return reply.code(201).send(await prisma.memberCategory.create({ data })) }
    catch (e: any) { if (e.code === 'P2002') return reply.code(409).send(errorFor('name','Este tipo de sócio já está cadastrado.')); throw e }
  })
  app.put('/member-categories/:id', { preHandler: app.requirePermission('users.manage') }, async (request: any, reply) => {
    const data = categoryData(request.body)
    if (!data) return reply.code(400).send({ message: 'Informe nome, descrição e valor anual válidos.' })
    try { return await prisma.memberCategory.update({ where: { id: request.params.id }, data }) }
    catch (e: any) { if (e.code === 'P2002') return reply.code(409).send(errorFor('name','Este tipo de sócio já está cadastrado.')); if(e.code==='P2025')return reply.code(404).send({message:'Tipo de sócio não encontrado.'}); throw e }
  })
  app.delete('/member-categories/:id', { preHandler: app.requirePermission('users.manage') }, async (request: any, reply) => {
    if (await prisma.member.count({ where: { categoryId: request.params.id } })) return reply.code(409).send({ message: 'Tipo de sócio utilizado; desative-o em vez de excluir.' })
    try { await prisma.memberCategory.delete({ where: { id: request.params.id } }); return { ok: true } } catch { return reply.code(404).send({ message: 'Tipo de sócio não encontrado.' }) }
  })
  app.get('/members/holders/search', { preHandler: app.requirePermission('members.view') }, async (request: any) => {
    const q = String(request.query?.q ?? '').trim()
    if (q.length < 2) return []
    const cpf = q.replace(/\D/g, '')
    const rows = await prisma.member.findMany({ where: { status: 'ACTIVE', category: { isDependent: false, requiresHolder: false }, OR: [{ person: { fullName: { contains: q, mode: 'insensitive' } } }, ...(cpf ? [{ person: { cpf: { contains: cpf } } }] : [])] }, include: { person: true }, orderBy: { person: { fullName: 'asc' } }, take: 8 })
    return rows.map((item: any) => ({ id: item.id, name: item.person.fullName, cpf: maskCpf(item.person.cpf) }))
  })
  app.post('/members/:id/photo', { preHandler: app.requirePermission('members.manage') }, modernPhoto)
  app.get('/members/:id/photo', { preHandler: app.authenticate }, async (request: any, reply) => serveModernOrLegacyMemberPhoto(request, reply, request.params.id))
  app.delete('/members/:id/photo', { preHandler: app.requirePermission('members.manage') }, async (request: any, reply) => {
    const member = await prisma.member.findUnique({ where: { id: request.params.id } })
    if (!member) return reply.code(404).send({ message: 'Associado não encontrado.' })
    const current = await prisma.person.findUnique({ where: { id: member.personId }, select: { photoAssetId: true } })
    await prisma.person.update({ where: { id: member.personId }, data: { photoAssetId: null, photoPath: null } })
    if (current?.photoAssetId) await prisma.mediaAsset.update({ where: { id: current.photoAssetId }, data: { deletedAt: new Date() } }).catch(() => undefined)
    return view(await prisma.member.findUniqueOrThrow({ where: { id: member.id }, include }))
  })
  app.get('/members', { preHandler: app.requirePermission('members.view') }, async (request: any) => {
    const q = request.query?.q?.trim()
    const cpf = q?.replace(/\D/g, '')
    const rows = await prisma.member.findMany({ where: { ...(request.query?.categoryId ? { categoryId: request.query.categoryId } : {}), ...(statuses.includes(request.query?.status) ? { status: request.query.status } : {}), ...(q ? { OR: [{ person: { fullName: { contains: q, mode: 'insensitive' } } }, ...(cpf ? [{ person: { cpf: { contains: cpf } } }] : []), { registrationNumber: { contains: q, mode: 'insensitive' } }, ...(normalizeCardCode(q) ? [{ cardCode: { contains: normalizeCardCode(q)! } }, { cardBarcode: { contains: normalizeCardCode(q)! } }] : [])] } : {}) }, include, orderBy: { person: { fullName: 'asc' } } })
    return rows.map(view)
  })
  app.get('/members/:id', { preHandler: app.requirePermission('members.view') }, async (request: any, reply) => {
    const row = await prisma.member.findUnique({ where: { id: request.params.id }, include })
    if (!row) return reply.code(404).send({ message: 'Associado não encontrado.' })
    return view(row)
  })
  app.get('/members/:id/activity', { preHandler: app.requirePermission('members.view') }, async (request: any, reply) => {
    const member = await prisma.member.findUnique({ where: { id: request.params.id }, select: { id: true, titularMemberId: true } })
    if (!member) return reply.code(404).send({ message: 'Associado não encontrado.' })
    const holderId = member.titularMemberId || member.id
    const family = await prisma.member.findUnique({ where: { id: holderId }, select: { id: true, person: { select: { fullName: true } }, dependentes: { where: { status: { not: 'TERMINATED' } }, select: { id: true, person: { select: { fullName: true } } } } } })
    if (!family) return reply.code(404).send({ message: 'Titular do grupo não encontrado.' })
    const memberIds = [family.id, ...family.dependentes.map((item: any) => item.id)]
    const personIds = await prisma.member.findMany({ where: { id: { in: memberIds } }, select: { id: true, personId: true, person: { select: { fullName: true } } } })
    const [invitations, reservations, accessEvents] = await Promise.all([
      prisma.visitorInvitation.findMany({ where: { quotaOwnerMemberId: family.id }, include: { visitor: { include: { person: true } }, sponsorMember: { include: { person: true } }, accessEvents: { where: { type: 'ENTRY' }, orderBy: { occurredAt: 'desc' }, take: 1 } }, orderBy: { createdAt: 'desc' }, take: 250 }),
      prisma.reservation.findMany({ where: { memberId: { in: memberIds } }, include: { space: true, member: { include: { person: true } } }, orderBy: [{ reservationDate: 'desc' }, { createdAt: 'desc' }], take: 250 }),
      prisma.accessEvent.findMany({ where: { personId: { in: personIds.map((item: any) => item.personId) }, type: 'ENTRY' }, include: { person: true, accessPoint: true, registeredBy: { include: { person: true } }, invitation: { include: { sponsorMember: { include: { person: true } }, visitor: { include: { person: true } } } } }, orderBy: { occurredAt: 'desc' }, take: 500 }),
    ])
    return { titular: { id: family.id, fullName: family.person.fullName }, members: personIds.map((item: any) => ({ id: item.id, fullName: item.person.fullName, isTitular: item.id === family.id })), invitations, reservations, accessEvents }
  })
  app.post('/members', { preHandler: app.requirePermission('members.manage') }, async (request: any, reply) => {
    const b = request.body ?? {}
    if (!b.fullName?.trim()) return reply.code(400).send(errorFor('fullName', 'Informe o nome completo.'))
    const cpf = normalizeCpf(b.cpf)
    if (!cpf) return reply.code(400).send(errorFor('cpf', 'Informe um CPF válido.'))
    const birthDate = date(b.birthDate)
    if (!birthDate) return reply.code(400).send(errorFor('birthDate', 'Informe uma data de nascimento válida.'))
    if (!b.categoryId) return reply.code(400).send(errorFor('categoryId', 'Selecione um tipo de sócio.'))
    const admissionDate = date(b.admissionDate)
    if (!admissionDate) return reply.code(400).send(errorFor('admissionDate', 'Informe uma data de ingresso válida.'))
    const hierarchyError = await hierarchy(b.categoryId, b.titularMemberId || null, b.relationship)
    if (hierarchyError) return reply.code(400).send(errorFor('titularMemberId', hierarchyError))
    if (await prisma.person.findUnique({ where: { cpf }, select: { id: true } })) return reply.code(409).send(errorFor('cpf', 'Este CPF já está cadastrado para outro sócio.'))
    const card = await cardCodeFrom(b)
    if (card.error) return reply.code(card.status!).send(card.error)
    const barcode = await cardBarcodeFrom(b)
    if (barcode.error) return reply.code(barcode.status!).send(barcode.error)
    try {
      const member = await prisma.$transaction(async (tx) => {
        const person = await tx.person.create({ data: { fullName: b.fullName.trim(), cpf, birthDate, phone: normalizePhone(b.phone), email: b.email?.trim().toLowerCase() || null, city: b.city?.trim() || null } })
        return tx.member.create({ data: { personId: person.id, categoryId: b.categoryId, titularMemberId: b.titularMemberId || null, relationship: b.relationship?.trim() || null, admissionDate, status: b.status || 'ACTIVE', notes: b.notes?.trim() || null, ...(card.value !== undefined ? { cardCode: card.value } : {}), ...(barcode.value !== undefined ? { cardBarcode: barcode.value } : {}) } })
      })
      await ensureUser(member.personId, birthDate)
      return reply.code(201).send(view(await prisma.member.findUniqueOrThrow({ where: { id: member.id }, include })))
    } catch (e: any) {
      if (e.code === 'P2002') return reply.code(409).send(errorFor('cpf', 'CPF, e-mail ou matrícula já cadastrado.'))
      throw e
    }
  })
  app.put('/members/:id', { preHandler: app.requirePermission('members.manage') }, async (request: any, reply) => {
    const b = request.body ?? {}
    const current = await prisma.member.findUnique({ where: { id: request.params.id }, include: { person: true } })
    if (!current) return reply.code(404).send({ message: 'Associado não encontrado.' })
    if (!b.fullName?.trim()) return reply.code(400).send(errorFor('fullName', 'Informe o nome completo.'))
    const cpf = normalizeCpf(b.cpf)
    if (!cpf) return reply.code(400).send(errorFor('cpf', 'Informe um CPF válido.'))
    const birthDate = date(b.birthDate)
    if (!birthDate) return reply.code(400).send(errorFor('birthDate', 'Informe uma data de nascimento válida.'))
    if (!b.categoryId) return reply.code(400).send(errorFor('categoryId', 'Selecione um tipo de sócio.'))
    const admissionDate = date(b.admissionDate)
    if (!admissionDate) return reply.code(400).send(errorFor('admissionDate', 'Informe uma data de ingresso válida.'))
    const hierarchyError = await hierarchy(b.categoryId, b.titularMemberId || null, b.relationship, current.id)
    if (hierarchyError) return reply.code(400).send(errorFor(hierarchyError.includes('titular') || hierarchyError.includes('parentesco') ? 'titularMemberId' : 'categoryId', hierarchyError))
    const owner = await prisma.person.findFirst({ where: { cpf, NOT: { id: current.personId } }, select: { member: { select: { id: true } } } })
    if (owner?.member) return reply.code(409).send(errorFor('cpf', 'Este CPF já está cadastrado para outro sócio.'))
    if (owner) return reply.code(409).send(errorFor('cpf', 'Este CPF já está cadastrado para outra pessoa.'))
    const card = await cardCodeFrom(b, current.id)
    if (card.error) return reply.code(card.status!).send(card.error)
    const barcode = await cardBarcodeFrom(b, current.id)
    if (barcode.error) return reply.code(barcode.status!).send(barcode.error)
    try {
      await prisma.$transaction([
        prisma.person.update({ where: { id: current.personId }, data: { fullName: b.fullName.trim(), cpf, birthDate, phone: normalizePhone(b.phone), email: b.email?.trim().toLowerCase() || null, city: b.city?.trim() || null } }),
        prisma.member.update({ where: { id: current.id }, data: { categoryId: b.categoryId, titularMemberId: b.titularMemberId || null, relationship: b.relationship?.trim() || null, admissionDate, status: b.status, notes: b.notes?.trim() || null, ...(card.value !== undefined ? { cardCode: card.value } : {}), ...(barcode.value !== undefined ? { cardBarcode: barcode.value } : {}) } }),
      ])
      await ensureUser(current.personId, birthDate)
      return view(await prisma.member.findUniqueOrThrow({ where: { id: current.id }, include }))
    } catch (e: any) {
      if (e.code === 'P2002') return reply.code(409).send(errorFor('cpf', 'Este CPF, e-mail ou matrícula já está cadastrado.'))
      throw e
    }
  })
  app.post('/members/:id/status', { preHandler: app.requirePermission('members.manage') }, async (request: any, reply) => {
    const status = request.body?.status
    if (!['ACTIVE', 'INACTIVE'].includes(status)) return reply.code(400).send(errorFor('status', 'Informe uma situação válida.'))
    const member = await prisma.member.findUnique({ where: { id: request.params.id }, include: { dependentes: { where: { status: { not: 'TERMINATED' } }, select: { id: true } }, person: { include: { user: { select: { id: true } } } } } })
    if (!member) return reply.code(404).send({ message: 'Associado não encontrado.' })
    if (status === 'INACTIVE' && member.dependentes.length) return reply.code(409).send(errorFor('status', 'Este sócio possui ' + member.dependentes.length + ' dependente(s). Resolva os vínculos antes da inativação.'))
    await prisma.$transaction([
      prisma.member.update({ where: { id: member.id }, data: { status } }),
      ...(status === 'INACTIVE' && member.person.user ? [prisma.user.update({ where: { id: member.person.user.id }, data: { active: false } })] : []),
    ])
    return view(await prisma.member.findUniqueOrThrow({ where: { id: member.id }, include }))
  })
  app.delete('/members/:id', { preHandler: app.requirePermission('members.manage') }, async (request: any, reply) => {
    const member = await prisma.member.findUnique({ where: { id: request.params.id }, include: { dependentes: { select: { id: true } }, invitations: { select: { id: true } }, charges: { select: { id: true } }, responsibleCharges: { select: { id: true } }, reservations: { select: { id: true } }, person: { include: { accessEvents: { select: { id: true } }, user: { include: { _count: { select: { approvedReservations: true, announcements: true, events: true, accessEvents: true, paymentRegistrations: true } } } } } } } })
    if (!member) return reply.code(404).send({ message: 'Associado não encontrado.' })
    const history = member.dependentes.length + member.invitations.length + member.charges.length + member.responsibleCharges.length + member.reservations.length + member.person.accessEvents.length
    const userHistory = member.person.user?._count ? Object.values(member.person.user._count).reduce((sum: number, value: any) => sum + value, 0) : 0
    if (member.dependentes.length) return reply.code(409).send({ message: 'Este sócio possui ' + member.dependentes.length + ' dependente(s). Resolva os vínculos antes da exclusão.' })
    if (history || userHistory) return reply.code(409).send({ message: 'Este sócio possui histórico ou vínculos que precisam ser preservados. Use “Inativar sócio”.' })
    await prisma.$transaction(async (tx) => {
      if (member.person.user) {
        await tx.userRole.deleteMany({ where: { userId: member.person.user.id } })
        await tx.user.delete({ where: { id: member.person.user.id } })
      }
      await tx.member.delete({ where: { id: member.id } })
      await tx.person.delete({ where: { id: member.personId } })
    })
    return { ok: true }
  })
  app.post('/members/:id/access/toggle', { preHandler: app.requirePermission('members.manage') }, async (request: any, reply) => {
    const member = await prisma.member.findUnique({ where: { id: request.params.id }, include: { person: true } })
    if (!member) return reply.code(404).send({ message: 'Associado não encontrado.' })
    const user = await ensureUser(member.personId, member.person.birthDate!)
    return prisma.user.update({ where: { id: user.id }, data: { active: request.body?.active !== false }, select: { id: true, active: true } })
  })
  app.post('/members/:id/access/reset-password', { preHandler: app.requirePermission('members.manage') }, async (request: any, reply) => {
    const member = await prisma.member.findUnique({ where: { id: request.params.id }, include: { person: true } })
    if (!member?.person.birthDate) return reply.code(404).send({ message: 'Associado ou nascimento não encontrado.' })
    const user = await ensureUser(member.personId, member.person.birthDate)
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(initialPassword(member.person.birthDate)), mustChangePassword: true, active: true } })
    return { ok: true, message: 'Senha redefinida para a data de nascimento.' }
  })
  app.get('/members/:id/dependents', { preHandler: app.requirePermission('members.view') }, async (request: any, reply) => {
    const row = await prisma.member.findUnique({ where: { id: request.params.id }, include })
    if (!row) return reply.code(404).send({ message: 'Associado não encontrado.' })
    return view(row).dependents
  })
  app.post('/members/:id/dependents', { preHandler: app.requirePermission('members.manage') }, async (request: any, reply) => {
    const holder = await prisma.member.findUnique({ where: { id: request.params.id } })
    const category = await prisma.memberCategory.findFirst({ where: { isDependent: true } })
    const b = request.body ?? {}
    const birthDate = date(b.birthDate)
    const cpf = normalizeCpf(b.cpf)
    if (!holder || !category) return reply.code(404).send({ message: 'Titular ou tipo dependente não encontrado.' })
    if (!b.fullName?.trim()) return reply.code(400).send(errorFor('fullName', 'Informe o nome completo.'))
    if (!cpf) return reply.code(400).send(errorFor('cpf', 'Informe um CPF válido.'))
    if (!birthDate) return reply.code(400).send(errorFor('birthDate', 'Informe uma data de nascimento válida.'))
    if (!b.relationship?.trim()) return reply.code(400).send(errorFor('relationship', 'Informe o parentesco.'))
    const person = await prisma.person.create({ data: { fullName: b.fullName.trim(), cpf, birthDate, phone: normalizePhone(b.phone), city: b.city || null } })
    const member = await prisma.member.create({ data: { personId: person.id, categoryId: category.id, titularMemberId: holder.id, relationship: b.relationship.trim(), admissionDate: birthDate, status: b.active === false ? 'INACTIVE' : 'ACTIVE' } })
    await ensureUser(person.id, birthDate)
    return view(await prisma.member.findUniqueOrThrow({ where: { id: member.id }, include }))
  })
  app.put('/members/:id/dependents/:dependentId', { preHandler: app.requirePermission('members.manage') }, async (request: any, reply) => {
    const member = await prisma.member.findFirst({ where: { id: request.params.dependentId, titularMemberId: request.params.id }, include: { person: true } })
    if (!member) return reply.code(404).send({ message: 'Dependente não encontrado.' })
    const b = request.body ?? {}
    const birthDate = date(b.birthDate)
    const cpf = normalizeCpf(b.cpf)
    if (!b.fullName?.trim()) return reply.code(400).send(errorFor('fullName', 'Informe o nome completo.'))
    if (!cpf) return reply.code(400).send(errorFor('cpf', 'Informe um CPF válido.'))
    if (!birthDate) return reply.code(400).send(errorFor('birthDate', 'Informe uma data de nascimento válida.'))
    await prisma.$transaction([
      prisma.person.update({ where: { id: member.personId }, data: { fullName: b.fullName.trim(), cpf, birthDate, phone: normalizePhone(b.phone), city: b.city || null } }),
      prisma.member.update({ where: { id: member.id }, data: { relationship: b.relationship, status: b.active === false ? 'INACTIVE' : 'ACTIVE' } }),
    ])
    return view(await prisma.member.findUniqueOrThrow({ where: { id: member.id }, include }))
  })
  app.delete('/members/:id/dependents/:dependentId', { preHandler: app.requirePermission('members.manage') }, async (request: any, reply) => {
    const member = await prisma.member.findFirst({ where: { id: request.params.dependentId, titularMemberId: request.params.id } })
    if (!member) return reply.code(404).send({ message: 'Dependente não encontrado.' })
    return prisma.member.update({ where: { id: member.id }, data: { status: 'INACTIVE' } })
  })
}
