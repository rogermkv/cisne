import assert from 'node:assert/strict'
import { prisma } from '../src/lib/prisma.js'
import { createAccessToken } from '../src/modules/core/auth/jwt.js'
import { env } from '../src/config/env.js'

// Smoke com o banco DEV: busca de sócio, entrada manual, reservas do dia, eventos e resumo para a Portaria.
const cpf = (seed: number) => {
  const digits = String(seed).padStart(9, '0').slice(0, 9).split('').map(Number)
  const calc = (length: number) => { let sum = 0; for (let i = 0; i < length; i += 1) sum += digits[i] * (length + 1 - i); const r = (sum * 10) % 11; return r === 10 ? 0 : r }
  digits.push(calc(9)); digits.push(calc(10)); return digits.join('')
}
const request = (token: string, body?: unknown) => ({ headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, payload: body })
const today = new Date().toLocaleDateString('sv-SE')

const main = async () => {
  const { buildApp } = await import('../src/app.js')
  const app = await buildApp()
  const admin = await prisma.user.findFirstOrThrow({ where: { roles: { some: { role: { name: 'ADMIN' } } } } })
  const adminToken = createAccessToken(admin.id, env.jwtSecret, 'ADMIN')
  const category = await prisma.memberCategory.findFirstOrThrow({ where: { active: true, isDependent: false, requiresHolder: false } })
  const seed = Number(String(Date.now()).slice(-9))
  const phone = `5599${String(seed).slice(-7)}`
  const surname = `Zelador${seed}`
  const people: string[] = []; const members: string[] = []; let spaceId = ''; let reservationId = ''; let eventId = ''
  try {
    const created = await app.inject({ method: 'POST', url: '/api/members', ...request(adminToken, { fullName: `Smoke Portaria ${surname}`, cpf: cpf(seed), birthDate: '1990-01-02', admissionDate: '2026-01-01', categoryId: category.id, phone }) })
    assert.equal(created.statusCode, 201, created.body)
    const member = created.json<any>(); members.push(member.id); people.push(member.person.id)
    const user = await prisma.user.findUniqueOrThrow({ where: { personId: member.person.id } })
    await prisma.user.update({ where: { id: user.id }, data: { mustChangePassword: false } })
    assert.equal((await app.inject({ method: 'PUT', url: '/api/administration/users/' + user.id, ...request(adminToken, { roles: ['SOCIO', 'PORTARIA'], active: true }) })).statusCode, 200)
    const gate = createAccessToken(user.id, env.jwtSecret, 'PORTARIA')

    // busca por nome, CPF e telefone; CPF e telefone mascarados
    for (const q of [surname.toLowerCase(), cpf(seed).slice(0, 7), phone.slice(-6)]) {
      const res = await app.inject({ method: 'GET', url: `/api/access/members/search?q=${encodeURIComponent(q)}`, ...request(gate) })
      assert.equal(res.statusCode, 200, res.body)
      const hit = res.json<any[]>().find((m) => m.memberId === member.id)
      assert.ok(hit, `busca por ${q} não achou o sócio`)
      assert.match(hit.cpf, /^\d{3}\.\*\*\*\.\*\*\*-\*\*$/); assert.equal(hit.phone, `(**) *****-${phone.slice(-4)}`)
    }
    assert.deepEqual((await app.inject({ method: 'GET', url: '/api/access/members/search?q=a', ...request(gate) })).json(), [])

    // entrada manual (esqueceu a carteirinha)
    const verdict = await app.inject({ method: 'POST', url: '/api/access/validate-member', ...request(gate, { memberId: member.id }) })
    assert.equal(verdict.statusCode, 200, verdict.body); assert.equal(verdict.json().allowed, true); assert.equal(verdict.json().method, 'MANUAL')
    const entry = await app.inject({ method: 'POST', url: '/api/access/check-in', ...request(gate, { memberId: member.id }) })
    assert.equal(entry.statusCode, 200, entry.body); assert.equal(entry.json().event.method, 'MANUAL')

    // painel do dia: data local, sócios × visitantes, por hora, CPF mascarado para a Portaria
    const stats = (await app.inject({ method: 'GET', url: `/api/access/stats?from=${today}&to=${today}`, ...request(gate) })).json<any>()
    assert.ok(stats.members >= 1); assert.equal(stats.byHour.length, 24); assert.ok(stats.byMethod.MANUAL >= 1)
    assert.equal(stats.byHour[new Date().getHours()].total >= 1, true)
    const events = (await app.inject({ method: 'GET', url: `/api/access/events?from=${today}&to=${today}`, ...request(gate) })).json<any[]>()
    const mine = events.find((e) => e.person.id === member.person.id)
    assert.ok(mine, 'entrada de agora não apareceu no dia local'); assert.match(mine.person.cpf, /\*\*\*/); assert.equal(mine.person.phone, null)

    // reservas do dia, busca pelo titular, sem valores
    const space = await prisma.reservableSpace.create({ data: { name: `Quiosque Smoke ${seed}`, price: 100, active: true } }); spaceId = space.id
    const reservation = await prisma.reservation.create({ data: { memberId: member.id, spaceId, reservationDate: new Date(`${today}T00:00:00.000Z`), startTime: '19:00', endTime: '23:00', status: 'APPROVED', totalAmount: 100 } }); reservationId = reservation.id
    const res = (await app.inject({ method: 'GET', url: `/api/access/reservations?date=${today}&q=${encodeURIComponent(surname)}`, ...request(gate) })).json<any>()
    assert.equal(res.reservations.length, 1); assert.equal(res.reservations[0].space, space.name); assert.equal(res.reservations[0].startTime, '19:00'); assert.equal(res.reservations[0].totalAmount, undefined)
    const other = (await app.inject({ method: 'GET', url: `/api/access/reservations?date=2000-01-01&q=${encodeURIComponent(surname)}`, ...request(gate) })).json<any>()
    assert.equal(other.reservations.length, 0)
    // sem busca: todos os espaços ativos do dia, o reservado com o titular, os outros livres; outro dia, o mesmo espaço livre
    const all = (await app.inject({ method: 'GET', url: `/api/access/reservations?date=${today}`, ...request(gate) })).json<any>()
    const listed = all.spaces.find((s: any) => s.id === space.id)
    assert.ok(listed, 'espaço reservado aparece na lista'); assert.equal(listed.reservations.length, 1); assert.equal(listed.reservations[0].startTime, '19:00')
    assert.ok(all.spaces.length >= 1)
    const otherDay = (await app.inject({ method: 'GET', url: '/api/access/reservations?date=2000-01-01', ...request(gate) })).json<any>()
    assert.equal(otherDay.date, '2000-01-01'); assert.equal(otherDay.spaces.find((s: any) => s.id === space.id)?.reservations.length ?? 0, 0)

    // eventos de hoje
    const start = new Date(); start.setHours(20, 0, 0, 0)
    const ev = await prisma.clubEvent.create({ data: { title: `Evento Smoke ${seed}`, description: 'smoke', location: 'Salão', startDateTime: start, active: true, createdByUserId: admin.id } }); eventId = ev.id
    const todayRes = (await app.inject({ method: 'GET', url: '/api/access/today', ...request(gate) })).json<any>()
    assert.ok(todayRes.events.some((e: any) => e.id === ev.id))

    // a Portaria continua sem acesso a reservas e sócios completos
    assert.equal((await app.inject({ method: 'GET', url: '/api/reservations', ...request(gate) })).statusCode, 403)
    assert.equal((await app.inject({ method: 'GET', url: '/api/members', ...request(gate) })).statusCode, 403)
    console.log('portaria-screens smoke PASS')
  } finally {
    if (eventId) await prisma.clubEvent.delete({ where: { id: eventId } }).catch(() => undefined)
    if (reservationId) { await prisma.reservationStatusHistory.deleteMany({ where: { reservationId } }).catch(() => undefined); await prisma.reservation.delete({ where: { id: reservationId } }) }
    if (spaceId) await prisma.reservableSpace.delete({ where: { id: spaceId } })
    await prisma.accessEvent.deleteMany({ where: { personId: { in: people } } })
    await prisma.userRole.deleteMany({ where: { user: { personId: { in: people } } } })
    await prisma.user.deleteMany({ where: { personId: { in: people } } })
    await prisma.member.deleteMany({ where: { id: { in: members } } })
    await prisma.person.deleteMany({ where: { id: { in: people } } })
    await app.close()
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1 }).finally(() => prisma.$disconnect())
