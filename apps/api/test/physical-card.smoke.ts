import assert from 'node:assert/strict'
import { prisma } from '../src/lib/prisma.js'
import { createAccessToken } from '../src/modules/core/auth/jwt.js'
import { env } from '../src/config/env.js'

// Smoke com o banco DEV: carteirinha física (cardCode) na ficha e na portaria, sem quebrar o QR do app.
const cpf = (seed: number) => {
  const digits = String(seed).padStart(9, '0').slice(0, 9).split('').map(Number)
  const calc = (length: number) => { let sum = 0; for (let i = 0; i < length; i += 1) sum += digits[i] * (length + 1 - i); const r = (sum * 10) % 11; return r === 10 ? 0 : r }
  digits.push(calc(9)); digits.push(calc(10)); return digits.join('')
}
const request = (token: string, body?: unknown) => ({ headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, payload: body })

const main = async () => {
  const { buildApp } = await import('../src/app.js')
  const app = await buildApp()
  const admin = await prisma.user.findFirstOrThrow({ where: { roles: { some: { role: { name: 'ADMIN' } } } } })
  const token = createAccessToken(admin.id, env.jwtSecret, 'ADMIN')
  const category = await prisma.memberCategory.findFirstOrThrow({ where: { active: true, isDependent: false, requiresHolder: false } })
  const seed = Number(String(Date.now()).slice(-9))
  const card = String(seed).slice(-6).padStart(6, '9')
  const people: string[] = []; const members: string[] = []
  try {
    const created = await app.inject({ method: 'POST', url: '/api/members', ...request(token, { fullName: 'Smoke Carteirinha Física', cpf: cpf(seed), birthDate: '1990-01-02', admissionDate: '2026-01-01', categoryId: category.id, cardCode: `${card}.01` }) })
    assert.equal(created.statusCode, 201, created.body)
    const holder = created.json<any>(); members.push(holder.id); people.push(holder.person.id)
    assert.equal(holder.cardCode, `${card}01`)

    const other = await app.inject({ method: 'POST', url: '/api/members', ...request(token, { fullName: 'Smoke Carteirinha Duplicada', cpf: cpf(seed + 1), birthDate: '1990-01-03', admissionDate: '2026-01-01', categoryId: category.id, cardCode: `${card}01` }) })
    assert.equal(other.statusCode, 409); assert.equal(other.json().field, 'cardCode')
    const invalid = await app.inject({ method: 'POST', url: '/api/members', ...request(token, { fullName: 'Smoke Carteirinha Inválida', cpf: cpf(seed + 2), birthDate: '1990-01-03', admissionDate: '2026-01-01', categoryId: category.id, cardCode: 'ab' }) })
    assert.equal(invalid.statusCode, 400); assert.equal(invalid.json().field, 'cardCode')

    // validação: com ponto, só dígitos e com quebra de linha (leitor USB)
    for (const typed of [`${card}.01`, `${card}01`, ` ${card}01\n`]) {
      const v = await app.inject({ method: 'POST', url: '/api/access/validate-credential', ...request(token, { credential: typed }) })
      assert.equal(v.statusCode, 200, v.body); const body = v.json<any>()
      assert.equal(body.person.fullName, 'Smoke Carteirinha Física'); assert.equal(body.method, 'PHYSICAL_CARD'); assert.equal(body.subject.cardCode, `${card}.01`); assert.equal(body.allowed, true)
    }
    const unknown = await app.inject({ method: 'POST', url: '/api/access/validate-credential', ...request(token, { credential: `${card}.77` }) })
    assert.match(unknown.json().message, new RegExp(`${card}.77`)); assert.equal(unknown.json().code, 'CARD_NOT_FOUND')
    assert.equal(unknown.statusCode, 404)

    // código de barras (ITF) é outro número: cadastrado à parte e lido pelo leitor
    const barcode = `0880${String(seed).slice(-8).padStart(8, '0')}`
    const linked = await app.inject({ method: 'PUT', url: '/api/members/' + holder.id, ...request(token, { fullName: holder.person.fullName, cpf: cpf(seed), birthDate: '1990-01-02', admissionDate: '2026-01-01', categoryId: category.id, status: 'ACTIVE', cardBarcode: barcode }) })
    assert.equal(linked.statusCode, 200, linked.body); assert.equal(linked.json().cardBarcode, barcode); assert.equal(linked.json().cardCode, `${card}01`)
    const byBarcode = await app.inject({ method: 'POST', url: '/api/access/validate-credential', ...request(token, { credential: barcode }) })
    assert.equal(byBarcode.statusCode, 200, byBarcode.body); assert.equal(byBarcode.json().method, 'PHYSICAL_CARD'); assert.equal(byBarcode.json().person.fullName, 'Smoke Carteirinha Física')
    const unknownBarcode = await app.inject({ method: 'POST', url: '/api/access/validate-credential', ...request(token, { credential: '099999999999' }) })
    assert.equal(unknownBarcode.statusCode, 404); assert.equal(unknownBarcode.json().code, 'BARCODE_NOT_FOUND')
    const badBarcode = await app.inject({ method: 'PUT', url: '/api/members/' + holder.id, ...request(token, { fullName: holder.person.fullName, cpf: cpf(seed), birthDate: '1990-01-02', admissionDate: '2026-01-01', categoryId: category.id, status: 'ACTIVE', cardBarcode: '12' }) })
    assert.equal(badBarcode.statusCode, 400); assert.equal(badBarcode.json().field, 'cardBarcode')

    // QR do app continua funcionando (campo novo e o antigo credentialToken)
    const person = await prisma.person.findUniqueOrThrow({ where: { id: holder.person.id } })
    for (const body of [{ credential: person.credentialToken }, { credentialToken: person.credentialToken }]) {
      const v = await app.inject({ method: 'POST', url: '/api/access/validate-credential', ...request(token, body) })
      assert.equal(v.statusCode, 200, v.body); assert.equal(v.json().method, 'QR_CODE')
    }

    // entrada pela carteirinha física fica registrada com o método certo
    const checkin = await app.inject({ method: 'POST', url: '/api/access/check-in', ...request(token, { credential: `${card}.01` }) })
    assert.equal(checkin.statusCode, 200, checkin.body); assert.equal(checkin.json().event.method, 'PHYSICAL_CARD')
    const again = await app.inject({ method: 'POST', url: '/api/access/check-in', ...request(token, { credential: `${card}01` }) })
    assert.equal(again.statusCode, 409)

    // inativo não entra
    await prisma.member.update({ where: { id: holder.id }, data: { status: 'INACTIVE' } })
    const v = await app.inject({ method: 'POST', url: '/api/access/validate-credential', ...request(token, { credential: `${card}.01` }) })
    assert.equal(v.json().allowed, false)

    // busca de sócios pelo número da carteirinha; edição remove o número
    const search = await app.inject({ method: 'GET', url: `/api/members?q=${card}.01`, ...request(token) })
    assert.ok(search.json<any[]>().some((m) => m.id === holder.id))
    const form = { fullName: holder.person.fullName, cpf: cpf(seed), birthDate: '1990-01-02', admissionDate: '2026-01-01', categoryId: category.id, status: 'ACTIVE', cardCode: '' }
    const cleared = await app.inject({ method: 'PUT', url: '/api/members/' + holder.id, ...request(token, form) })
    assert.equal(cleared.statusCode, 200, cleared.body); assert.equal(cleared.json().cardCode, null)
    const kept = await app.inject({ method: 'PUT', url: '/api/members/' + holder.id, ...request(token, { ...form, cardCode: undefined }) })
    assert.equal(kept.statusCode, 200)
    console.log('physical-card smoke PASS')
  } finally {
    await prisma.accessEvent.deleteMany({ where: { personId: { in: people } } })
    await prisma.user.deleteMany({ where: { personId: { in: people } } })
    await prisma.member.deleteMany({ where: { id: { in: members } } })
    await prisma.person.deleteMany({ where: { id: { in: people } } })
    await app.close()
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1 }).finally(() => prisma.$disconnect())
