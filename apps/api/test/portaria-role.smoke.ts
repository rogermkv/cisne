import assert from 'node:assert/strict'
import { prisma } from '../src/lib/prisma.js'
import { createAccessToken } from '../src/modules/core/auth/jwt.js'
import { env } from '../src/config/env.js'

// Smoke com o banco DEV: papel Portaria só valida carteirinhas e registra entradas.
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
  const adminToken = createAccessToken(admin.id, env.jwtSecret, 'ADMIN')
  const category = await prisma.memberCategory.findFirstOrThrow({ where: { active: true, isDependent: false, requiresHolder: false } })
  const seed = Number(String(Date.now()).slice(-9))
  const card = String(seed).slice(-6).padStart(6, '9')
  const people: string[] = []; const members: string[] = []
  try {
    const roles = (await app.inject({ method: 'GET', url: '/api/administration/roles', ...request(adminToken) })).json<any[]>().map((r) => r.name).sort()
    assert.deepEqual(roles, ['ADMIN', 'PORTARIA', 'SECRETARIA', 'SOCIO'])
    const perms = await prisma.rolePermission.findMany({ where: { role: { name: 'PORTARIA' } }, include: { permission: true } })
    assert.deepEqual(perms.map((r) => r.permission.key).sort(), ['access.manage', 'access.view'])

    const created = await app.inject({ method: 'POST', url: '/api/members', ...request(adminToken, { fullName: 'Smoke Porteiro', cpf: cpf(seed), birthDate: '1990-01-02', admissionDate: '2026-01-01', categoryId: category.id, cardCode: `${card}.00` }) })
    assert.equal(created.statusCode, 201, created.body)
    const member = created.json<any>(); members.push(member.id); people.push(member.person.id)
    const user = await prisma.user.findUniqueOrThrow({ where: { personId: member.person.id } })
    await prisma.user.update({ where: { id: user.id }, data: { mustChangePassword: false } })
    const assign = await app.inject({ method: 'PUT', url: '/api/administration/users/' + user.id, ...request(adminToken, { roles: ['SOCIO', 'PORTARIA'], active: true }) })
    assert.equal(assign.statusCode, 200, assign.body)

    const gate = createAccessToken(user.id, env.jwtSecret, 'PORTARIA')
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', ...request(gate) })
    assert.deepEqual(me.json().user.assignedRoles.sort(), ['PORTARIA', 'SOCIO']); assert.equal(me.json().user.activeRole, 'PORTARIA')

    const valid = await app.inject({ method: 'POST', url: '/api/access/validate-credential', ...request(gate, { credential: `${card}.00` }) })
    assert.equal(valid.statusCode, 200, valid.body); assert.equal(valid.json().allowed, true)
    const photo = await app.inject({ method: 'GET', url: `/api/members/${member.id}/photo`, ...request(gate) })
    assert.equal(photo.statusCode, 404) // sem foto cadastrada, mas passou pela permissão (não é 403)
    const entry = await app.inject({ method: 'POST', url: '/api/access/check-in', ...request(gate, { credential: `${card}00` }) })
    assert.equal(entry.statusCode, 200, entry.body)
    const events = await app.inject({ method: 'GET', url: '/api/access/events', ...request(gate) })
    assert.equal(events.statusCode, 200)

    for (const url of ['/api/members', '/api/finance/overview', '/api/reservations', '/api/administration/users', '/api/visitors']) {
      const res = await app.inject({ method: 'GET', url, ...request(gate) })
      assert.ok(res.statusCode === 403 || res.statusCode === 404, `${url} deveria ser negado, veio ${res.statusCode}`)
    }
    // com o papel Sócio ativo, a mesma pessoa não acessa a portaria
    const asMember = createAccessToken(user.id, env.jwtSecret, 'SOCIO')
    const denied = await app.inject({ method: 'POST', url: '/api/access/validate-credential', ...request(asMember, { credential: `${card}.00` }) })
    assert.equal(denied.statusCode, 403)
    console.log('portaria-role smoke PASS')
  } finally {
    await prisma.accessEvent.deleteMany({ where: { personId: { in: people } } })
    await prisma.userRole.deleteMany({ where: { user: { personId: { in: people } } } })
    await prisma.user.deleteMany({ where: { personId: { in: people } } })
    await prisma.member.deleteMany({ where: { id: { in: members } } })
    await prisma.person.deleteMany({ where: { id: { in: people } } })
    await app.close()
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1 }).finally(() => prisma.$disconnect())
