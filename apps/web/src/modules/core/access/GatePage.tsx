import { lazy, Suspense, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowLeft, CalendarDays, Camera, CheckCircle, ChevronLeft, ChevronRight, Home, ListChecks, LogOut, MapPin, ScanLine, Search, UserRound, UserRoundCheck, XCircle } from 'lucide-react'
import { apiRequest } from '../../../api/client'
import { useAuth } from '../auth/AuthProvider'
import { RoleSwitcher } from '../auth/RoleSelection'
import { PrivateMemberPhoto, usePrivateMemberPhoto } from '../../../components/PrivateMemberPhoto'
import './gate.css'

const Scanner = lazy(() => import('./Scanner').then(m => ({ default: m.Scanner })))
const headers = () => ({ Authorization: `Bearer ${sessionStorage.getItem('cisne.accessToken') || ''}`, 'Content-Type': 'application/json' })
const get = <T,>(url: string) => apiRequest<T>(url, { headers: headers() })
const post = <T,>(url: string, body: unknown) => apiRequest<T>(url, { method: 'POST', headers: headers(), body: JSON.stringify(body) })
const methodLabel: Record<string, string> = { QR_CODE: 'QR do app', PHYSICAL_CARD: 'Carteirinha física', CPF_SEARCH: 'Visitante (CPF)', MANUAL: 'Busca manual' }
const statusLabel: Record<string, string> = { ACTIVE: 'Ativo', INACTIVE: 'Inativo', SUSPENDED: 'Suspenso', TERMINATED: 'Desligado' }
const reservationLabel: Record<string, string> = { REQUESTED: 'Aguardando aprovação', APPROVED: 'Confirmada', COMPLETED: 'Concluída' }
const time = (value: string) => new Date(value).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
const today = () => new Date().toLocaleDateString('sv-SE')
const shiftDay = (date: string, days: number) => { const d = new Date(`${date}T12:00:00`); d.setDate(d.getDate() + days); return d.toLocaleDateString('sv-SE') }
const dayLabel = (date: string) => date === today() ? 'Hoje' : date === shiftDay(today(), -1) ? 'Ontem' : date === shiftDay(today(), 1) ? 'Amanhã' : new Date(`${date}T12:00:00`).toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' })

type Tab = 'home' | 'search' | 'entries' | 'reservations'
type Pending = { kind: 'member'; body: { credential?: string; memberId?: string }; data: any } | { kind: 'visitor'; body: { cpf: string }; data: any }
type Notice = { tone: 'ok' | 'error'; text: string } | null

/** Portaria: app de 4 abas (Início, Buscar, Entradas, Reservas) com menu fixo embaixo. */
export function GatePage() {
  const { user, logout } = useAuth()
  const [tab, setTab] = useState<Tab>('home')
  const [pending, setPending] = useState<Pending | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)

  const back = useCallback(() => { if (pending) { setPending(null); setNotice(null) } else if (tab !== 'home') setTab('home') }, [pending, tab])
  useEffect(() => { const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') back() }; window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey) }, [back])
  const go = (next: Tab) => { setTab(next); setPending(null); setNotice(null) }

  const allowed = pending ? (pending.kind === 'member' ? pending.data.allowed : pending.data.authorized) : false
  const register = async () => {
    if (!pending || !allowed || busy) return
    setBusy(true)
    try {
      await post('/api/access/check-in', pending.body)
      const name = pending.kind === 'member' ? pending.data.person.fullName : pending.data.visitor.person.fullName
      setNotice({ tone: 'ok', text: `Entrada registrada: ${name}` }); setPending(null); setRefresh(n => n + 1)
    } catch (e: any) { setNotice({ tone: 'error', text: e.message || 'Não foi possível registrar a entrada.' }) }
    finally { setBusy(false) }
  }
  // Carteirinha passada no leitor com um resultado ainda aberto: abre o novo resultado, nunca registra o anterior.
  const rescan = async (credential: string) => {
    setBusy(true); setNotice(null)
    try { setPending({ kind: 'member', body: { credential }, data: await post<any>('/api/access/validate-credential', { credential }) }) }
    catch (e: any) { setPending(null); setNotice({ tone: 'error', text: e.message || 'Carteirinha não encontrada.' }) }
    finally { setBusy(false) }
  }
  const ctx = { pending, setPending, notice, setNotice, busy, setBusy, register, back, refresh, rescan }
  const titles: Record<Tab, string> = { home: 'Portaria', search: 'Buscar sócio', entries: 'Entradas', reservations: 'Reservas' }

  return <div className="gate">
    <header className="gate__bar">
      <div className="gate__brand">{tab !== 'home' || pending ? <button type="button" className="gate__back" onClick={back} aria-label="Voltar"><ArrowLeft size={22} /></button> : <img src="/cisne222.png" alt="" />}<div><strong>{titles[tab]}</strong><span>Clube Ser Cisne · {user?.name}</span></div></div>
      <div className="gate__user"><RoleSwitcher /><button type="button" className="gate__logout" onClick={logout} aria-label="Sair"><LogOut size={18} /><span>Sair</span></button></div>
    </header>
    <main className="gate__main">
      {notice && <div className={`gate__notice gate__notice--${notice.tone}`} role="status">{notice.tone === 'ok' ? <CheckCircle size={20} /> : <XCircle size={20} />}{notice.text}</div>}
      {pending ? <Verdict {...ctx} allowed={allowed} /> : tab === 'home' ? <HomeTab {...ctx} onOpen={go} /> : tab === 'search' ? <SearchTab {...ctx} /> : tab === 'entries' ? <EntriesTab refresh={refresh} /> : <ReservationsTab />}
    </main>
    <nav className="gate__nav" aria-label="Menu da portaria">{([['home', 'Início', Home], ['search', 'Buscar', Search], ['entries', 'Entradas', ListChecks], ['reservations', 'Reservas', CalendarDays]] as const).map(([key, label, Icon]) => <button type="button" key={key} className={tab === key && !pending ? 'active' : ''} aria-current={tab === key ? 'page' : undefined} onClick={() => go(key)}><Icon size={22} /><span>{label}</span></button>)}</nav>
  </div>
}

type Ctx = { pending: Pending | null; setPending: (p: Pending | null) => void; notice: Notice; setNotice: (n: Notice) => void; busy: boolean; setBusy: (b: boolean) => void; register: () => void; back: () => void; refresh: number; rescan: (credential: string) => void }

function Verdict({ pending, busy, register, back, allowed, rescan }: Ctx & { allowed: boolean }) {
  // Teclado/leitor USB: Enter sozinho registra; caracteres seguidos de Enter são uma nova carteirinha.
  useEffect(() => {
    let buffer = ''
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target && ['INPUT', 'BUTTON', 'SELECT', 'TEXTAREA'].includes(target.tagName)) return
      if (e.key === 'Enter') { e.preventDefault(); const code = buffer.trim(); buffer = ''; if (code) rescan(code); else if (allowed) register() }
      else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) buffer += e.key
    }
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey)
  }, [allowed, register, rescan])
  const member = pending?.kind === 'member' ? pending.data : null
  const photo = usePrivateMemberPhoto(member?.subject?.memberId, member?.subject?.memberId)
  if (!pending) return null
  const subject = member?.subject
  const visitor = pending.kind === 'visitor' ? pending.data : null
  const reason = member ? (member.accessBlock ? `${member.accessBlock.count} parcela(s) de anuidade em atraso — encaminhar à secretaria.` : subject.status !== 'ACTIVE' ? `Cadastro ${statusLabel[subject.status]?.toLowerCase() || 'não ativo'}.` : '')
    : visitor.visitor.blocked ? 'Visitante bloqueado.' : !visitor.visitor.active ? 'Visitante inativo.' : !visitor.invitations.length ? 'Sem convite válido.' : visitor.seasonQuota?.available <= 0 ? 'Cota de entradas da temporada esgotada.' : ''
  return <section className={`gate__result ${allowed ? 'gate__result--ok' : 'gate__result--denied'}`} aria-live="polite">
    <div className="gate__photo">{photo ? <img src={photo} alt="Foto" /> : <UserRound size={64} aria-label="Sem foto" />}</div>
    <div className="gate__who">
      {member ? <><h2>{member.person.fullName}</h2><p>{subject.type} · {subject.category}{subject.holderName ? ` · Titular: ${subject.holderName}` : ''}</p><p className="gate__meta">Matrícula {subject.registrationNumber}{subject.cardCode ? ` · Carteirinha ${subject.cardCode}` : ''} · {methodLabel[member.method] || ''}</p></>
        : <><h2>{visitor.visitor.person.fullName}</h2><p>Visitante{visitor.sponsor ? ` · Convidado de ${visitor.sponsor}` : ''}</p><p className="gate__meta">CPF {visitor.visitor.person.cpf}{visitor.seasonQuota ? ` · ${visitor.seasonQuota.available} de ${visitor.seasonQuota.limit} entradas restantes na temporada` : ''}</p></>}
      <strong className="gate__verdict">{allowed ? 'LIBERADO' : 'NÃO LIBERADO'}</strong>{!allowed && reason && <p className="gate__reason">{reason}</p>}
      <div className="gate__actions">{allowed && <button type="button" className="gate__register" onClick={register} disabled={busy}><CheckCircle size={22} /> Registrar entrada</button>}<button type="button" className="gate__cancel" onClick={back}><ArrowLeft size={20} /> Voltar</button></div>
      <small className="gate__hint">{allowed ? 'Enter registra · Esc volta sem registrar · pode passar a próxima carteirinha' : 'Esc volta · pode passar a próxima carteirinha'}</small>
    </div>
  </section>
}

function HomeTab({ setPending, setNotice, busy, setBusy, refresh, onOpen }: Ctx & { onOpen: (tab: Tab) => void }) {
  const [mode, setMode] = useState<'member' | 'visitor'>('member')
  const [code, setCode] = useState(''); const [cpf, setCpf] = useState(''); const [camera, setCamera] = useState(false)
  const [stats, setStats] = useState<any>(); const [events, setEvents] = useState<any[]>([])
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => { const d = today(); get<any>(`/api/access/stats?from=${d}&to=${d}`).then(setStats).catch(() => undefined); get<any>('/api/access/today').then(r => setEvents(r.events)).catch(() => undefined) }, [refresh])
  const validate = async (raw: string) => {
    const credential = raw.trim(); if (!credential) return
    setBusy(true); setNotice(null); setCode('')
    try { setPending({ kind: 'member', body: { credential }, data: await post<any>('/api/access/validate-credential', { credential }) }) }
    catch (e: any) { setNotice({ tone: 'error', text: e.message || 'Carteirinha não encontrada.' }); input.current?.focus() }
    finally { setBusy(false) }
  }
  const findVisitor = async (event: FormEvent) => {
    event.preventDefault(); const digits = cpf.replace(/\D/g, ''); if (!digits) return
    setBusy(true); setNotice(null)
    try { setPending({ kind: 'visitor', body: { cpf: digits }, data: await get<any>(`/api/access/visitor/${digits}`) }); setCpf('') }
    catch (e: any) { setNotice({ tone: 'error', text: e.message || 'Visitante não encontrado.' }) }
    finally { setBusy(false) }
  }
  const onScan = useCallback((text: string) => { setCamera(false); validate(text) }, [])
  return <>
    <section className="gate__stats" aria-label="Resumo de hoje"><button type="button" onClick={() => onOpen('entries')}><span>Entradas hoje</span><strong>{stats?.entries ?? '—'}</strong></button><button type="button" onClick={() => onOpen('entries')}><span>Sócios</span><strong>{stats?.members ?? '—'}</strong></button><button type="button" onClick={() => onOpen('entries')}><span>Visitantes</span><strong>{stats?.visitors ?? '—'}</strong></button></section>
    <div className="gate__segmented" role="tablist"><button type="button" role="tab" aria-selected={mode === 'member'} className={mode === 'member' ? 'active' : ''} onClick={() => setMode('member')}><ScanLine size={18} /> Carteirinha</button><button type="button" role="tab" aria-selected={mode === 'visitor'} className={mode === 'visitor' ? 'active' : ''} onClick={() => setMode('visitor')}><UserRoundCheck size={18} /> Visitante</button></div>
    {mode === 'member'
      ? <form className="gate__reader" onSubmit={e => { e.preventDefault(); validate(code) }}><label htmlFor="gate-code">Passe a carteirinha no leitor, use a câmera ou digite o número</label><div className="gate__reader-row"><input id="gate-code" ref={input} autoFocus autoComplete="off" value={code} onChange={e => setCode(e.target.value)} placeholder="006206.00" disabled={busy} /><button type="submit" disabled={busy || !code.trim()}>Validar</button></div><div className="gate__reader-links"><button type="button" className="gate__camera" onClick={() => setCamera(true)}><Camera size={20} /> Ler pela câmera</button><button type="button" className="gate__camera" onClick={() => onOpen('search')}><Search size={20} /> Esqueceu a carteirinha?</button></div></form>
      : <form className="gate__reader" onSubmit={findVisitor}><label htmlFor="gate-cpf">CPF do visitante</label><div className="gate__reader-row"><input id="gate-cpf" autoFocus inputMode="numeric" autoComplete="off" value={cpf} onChange={e => setCpf(e.target.value)} placeholder="000.000.000-00" disabled={busy} /><button type="submit" disabled={busy || !cpf.trim()}>Buscar</button></div></form>}
    {events.length > 0 && <section className="gate__card"><h2>Eventos de hoje</h2><ul className="gate__events">{events.map(ev => <li key={ev.id}><time>{time(ev.startDateTime)}{ev.endDateTime ? `–${time(ev.endDateTime)}` : ''}</time><strong>{ev.title}</strong>{ev.location && <span><MapPin size={13} /> {ev.location}</span>}</li>)}</ul></section>}
    {camera && <Suspense fallback={null}><Scanner onResult={onScan} onClose={() => { setCamera(false); input.current?.focus() }} /></Suspense>}
  </>
}

function SearchTab({ setPending, setNotice, setBusy, refresh }: Ctx) {
  const [q, setQ] = useState(''); const [rows, setRows] = useState<any[] | null>(null); const [loading, setLoading] = useState(false)
  useEffect(() => {
    const term = q.trim(); if (term.length < 2) { setRows(null); return }
    let alive = true; setLoading(true)
    const timer = window.setTimeout(() => { get<any[]>(`/api/access/members/search?q=${encodeURIComponent(term)}`).then(r => { if (alive) setRows(r) }).catch(e => alive && setNotice({ tone: 'error', text: e.message })).finally(() => alive && setLoading(false)) }, 300)
    return () => { alive = false; window.clearTimeout(timer) }
  }, [q, refresh])
  const open = async (memberId: string) => {
    setBusy(true); setNotice(null)
    try { setPending({ kind: 'member', body: { memberId }, data: await post<any>('/api/access/validate-member', { memberId }) }) }
    catch (e: any) { setNotice({ tone: 'error', text: e.message }) }
    finally { setBusy(false) }
  }
  return <>
    <div className="gate__reader"><label htmlFor="gate-search">Nome, CPF, telefone, matrícula ou nº da carteirinha</label><div className="gate__reader-row"><input id="gate-search" autoFocus autoComplete="off" value={q} onChange={e => setQ(e.target.value)} placeholder="Ex.: Maria Silva ou 99999-1234" /></div></div>
    {loading && <p className="gate__empty">Buscando…</p>}
    {!loading && rows && !rows.length && <p className="gate__empty">Nenhum sócio encontrado.</p>}
    {rows && rows.length > 0 && <ul className="gate__list">{rows.map(m => <li key={m.memberId}><button type="button" onClick={() => open(m.memberId)}><span className="gate__thumb">{m.hasPhoto ? <PrivateMemberPhoto memberId={m.memberId} alt="" /> : <UserRound size={26} />}</span><span className="gate__list-text"><strong>{m.fullName}</strong><small>{m.type} · {m.category}{m.holderName ? ` · Titular: ${m.holderName}` : ''}</small><small>Matrícula {m.registrationNumber}{m.cardCode ? ` · Carteirinha ${m.cardCode}` : ''} · CPF {m.cpf}{m.phone ? ` · ${m.phone}` : ''}</small></span>{m.status !== 'ACTIVE' && <span className="gate__badge">{statusLabel[m.status]}</span>}</button></li>)}</ul>}
    {!rows && <p className="gate__empty">Digite pelo menos 2 letras ou números.</p>}
  </>
}

function DayPicker({ date, onChange }: { date: string; onChange: (d: string) => void }) {
  return <div className="gate__day"><button type="button" onClick={() => onChange(shiftDay(date, -1))} aria-label="Dia anterior"><ChevronLeft size={20} /></button><label><strong>{dayLabel(date)}</strong><input type="date" value={date} onChange={e => e.target.value && onChange(e.target.value)} aria-label="Escolher dia" /></label><button type="button" onClick={() => onChange(shiftDay(date, 1))} aria-label="Próximo dia"><ChevronRight size={20} /></button></div>
}

function EntriesTab({ refresh }: { refresh: number }) {
  const [date, setDate] = useState(today()); const [q, setQ] = useState(''); const [stats, setStats] = useState<any>(); const [events, setEvents] = useState<any[]>([]); const [loading, setLoading] = useState(true)
  useEffect(() => { setLoading(true); Promise.all([get<any>(`/api/access/stats?from=${date}&to=${date}`), get<any[]>(`/api/access/events?from=${date}&to=${date}`)]).then(([s, e]) => { setStats(s); setEvents(e) }).catch(() => undefined).finally(() => setLoading(false)) }, [date, refresh])
  const term = q.trim().toLocaleLowerCase('pt-BR')
  const visible = term ? events.filter(e => e.person.fullName.toLocaleLowerCase('pt-BR').includes(term)) : events
  const hours = (stats?.byHour || []).filter((h: any) => h.hour >= 6 && h.hour <= 23)
  const max = Math.max(1, ...hours.map((h: any) => h.total))
  return <>
    <DayPicker date={date} onChange={setDate} />
    <section className="gate__stats gate__stats--four"><div><span>Total</span><strong>{stats?.entries ?? '—'}</strong></div><div><span>Sócios</span><strong>{stats?.members ?? '—'}</strong></div><div><span>Visitantes</span><strong>{stats?.visitors ?? '—'}</strong></div><div><span>Sem carteirinha</span><strong>{stats ? stats.byMethod?.MANUAL || 0 : '—'}</strong></div></section>
    <Card title="Entradas por hora"><div className="gate__hours" aria-label="Entradas por hora">{hours.map((h: any) => <div key={h.hour} title={`${h.hour}h: ${h.total}`}><span style={{ height: `${h.total ? Math.max(6, Math.round(h.total / max * 100)) : 0}%` }} /><small>{h.hour}</small></div>)}</div></Card>
    <Card title={`Quem entrou (${visible.length})`}><input className="gate__filter" value={q} onChange={e => setQ(e.target.value)} placeholder="Filtrar por nome" aria-label="Filtrar por nome" />{loading ? <p className="gate__empty">Carregando…</p> : visible.length ? <ul className="gate__entries">{visible.map(ev => <li key={ev.id}><time>{time(ev.occurredAt)}</time><strong>{ev.person.fullName}</strong><span>{ev.person.member?.category?.name || 'Visitante'} · {methodLabel[ev.method] || ev.method}</span></li>)}</ul> : <p className="gate__empty">Nenhuma entrada neste dia.</p>}</Card>
  </>
}

function ReservationsTab() {
  const [date, setDate] = useState(today()); const [q, setQ] = useState(''); const [spaces, setSpaces] = useState<any[]>([]); const [loading, setLoading] = useState(true); const [failed, setFailed] = useState(false)
  useEffect(() => { let alive = true; setLoading(true); setFailed(false); const timer = window.setTimeout(() => { get<any>(`/api/access/reservations?date=${date}&q=${encodeURIComponent(q.trim())}`).then(r => alive && setSpaces(r.spaces || [])).catch(() => alive && setFailed(true)).finally(() => alive && setLoading(false)) }, 250); return () => { alive = false; window.clearTimeout(timer) } }, [date, q])
  const reserved = spaces.filter(s => s.reservations.length).length
  const time = (r: any) => r.startTime || r.endTime ? `${r.startTime || '—'} às ${r.endTime || '—'}` : 'Dia inteiro'
  return <>
    <DayPicker date={date} onChange={setDate} />
    <div className="gate__reader"><label htmlFor="gate-res">Filtrar por titular ou espaço (opcional)</label><div className="gate__reader-row"><input id="gate-res" autoComplete="off" value={q} onChange={e => setQ(e.target.value)} placeholder="Ex.: João, quiosque 3" /></div></div>
    {loading ? <p className="gate__empty">Carregando…</p> : failed ? <p className="gate__empty">Não foi possível carregar os espaços.</p> : spaces.length ? <>
      <p className="gate__spaces-summary">{q.trim() ? `${spaces.length} espaço(s) encontrado(s)` : `${reserved} de ${spaces.length} espaços reservados neste dia`}</p>
      <ul className="gate__reservations">{spaces.map(s => { const pending = s.reservations.length && s.reservations.every((r: any) => r.status === 'REQUESTED'); return <li key={s.id} className={s.reservations.length ? (pending ? 'pending' : 'busy') : 'free'}>
        <div className="gate__space"><MapPin size={20} /><strong>{s.name}</strong><span className="gate__badge">{s.reservations.length ? (pending ? 'Aguardando aprovação' : 'Reservado') : 'Livre'}</span></div>
        {s.reservations.map((r: any) => <div key={r.id} className="gate__booking"><p>Titular: <strong>{r.holderName}</strong>{r.reservedBy !== r.holderName ? ` · reservado por ${r.reservedBy}` : ''}</p><p className="gate__time">{time(r)}{s.reservations.length > 1 || r.status === 'REQUESTED' ? ` · ${reservationLabel[r.status] || r.status}` : ''}</p></div>)}
        {s.description && <small>{s.description}</small>}
      </li> })}</ul>
    </> : <p className="gate__empty">{q.trim() ? 'Nenhum espaço ou reserva encontrado.' : 'Nenhum espaço cadastrado.'}</p>}
  </>
}

function Card({ title, children }: { title: string; children: ReactNode }) { return <section className="gate__card"><h2>{title}</h2>{children}</section> }
