import { lazy, Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Camera, CheckCircle, LogOut, ScanLine, UserRound, UserRoundCheck, XCircle } from 'lucide-react'
import { apiRequest } from '../../../api/client'
import { useAuth } from '../auth/AuthProvider'
import { RoleSwitcher } from '../auth/RoleSelection'
import { usePrivateMemberPhoto } from '../../../components/PrivateMemberPhoto'
import './gate.css'

const Scanner = lazy(() => import('./Scanner').then(m => ({ default: m.Scanner })))
const headers = () => ({ Authorization: `Bearer ${sessionStorage.getItem('cisne.accessToken') || ''}`, 'Content-Type': 'application/json' })
const methodLabel: Record<string, string> = { QR_CODE: 'QR do app', PHYSICAL_CARD: 'Carteirinha física', CPF_SEARCH: 'Visitante (CPF)', MANUAL: 'Manual' }
const time = (value: string) => new Date(value).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })

type Result =
  | { kind: 'member'; credential: string; data: any }
  | { kind: 'visitor'; cpf: string; data: any }

/** Tela única do papel Portaria: ler carteirinha (leitor USB, câmera ou digitação), conferir e registrar a entrada. */
export function GatePage() {
  const { user, logout } = useAuth()
  const [tab, setTab] = useState<'member' | 'visitor'>('member')
  const [code, setCode] = useState('')
  const [cpf, setCpf] = useState('')
  const [result, setResult] = useState<Result | null>(null)
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [camera, setCamera] = useState(false)
  const [events, setEvents] = useState<any[]>([])
  const input = useRef<HTMLInputElement>(null)
  const photo = usePrivateMemberPhoto(result?.kind === 'member' ? result.data.subject?.memberId : null, result?.kind === 'member' ? result.credential : null)

  const loadEvents = useCallback(() => { apiRequest<any[]>('/api/access/events', { headers: headers() }).then(setEvents).catch(() => undefined) }, [])
  useEffect(loadEvents, [loadEvents])
  const focus = () => window.setTimeout(() => input.current?.focus(), 0)

  const validateMember = async (raw: string) => {
    const credential = raw.trim(); if (!credential) return
    setBusy(true); setNotice(null); setCode('')
    try { setResult({ kind: 'member', credential, data: await apiRequest<any>('/api/access/validate-credential', { method: 'POST', headers: headers(), body: JSON.stringify({ credential }) }) }) }
    catch (e: any) { setResult(null); setNotice({ tone: 'error', text: e.message || 'Carteirinha não encontrada.' }) }
    finally { setBusy(false); focus() }
  }
  const validateVisitor = async (event: FormEvent) => {
    event.preventDefault(); const digits = cpf.replace(/\D/g, ''); if (!digits) return
    setBusy(true); setNotice(null)
    try { setResult({ kind: 'visitor', cpf: digits, data: await apiRequest<any>(`/api/access/visitor/${digits}`, { headers: headers() }) }) }
    catch (e: any) { setResult(null); setNotice({ tone: 'error', text: e.message || 'Visitante não encontrado.' }) }
    finally { setBusy(false) }
  }
  const allowed = result ? (result.kind === 'member' ? result.data.allowed : result.data.authorized) : false
  const register = async () => {
    if (!result || !allowed || busy) return
    setBusy(true)
    try {
      await apiRequest('/api/access/check-in', { method: 'POST', headers: headers(), body: JSON.stringify(result.kind === 'member' ? { credential: result.credential } : { cpf: result.cpf }) })
      const name = result.kind === 'member' ? result.data.person.fullName : result.data.visitor.person.fullName
      setNotice({ tone: 'ok', text: `Entrada registrada: ${name}` }); setResult(null); setCpf(''); loadEvents()
    } catch (e: any) { setNotice({ tone: 'error', text: e.message || 'Não foi possível registrar a entrada.' }) }
    finally { setBusy(false); if (tab === 'member') focus() }
  }
  // Leitor USB digita o número e aperta Enter: com texto, valida; com o campo vazio, confirma a entrada mostrada.
  const submitMember = (event: FormEvent) => { event.preventDefault(); if (code.trim()) validateMember(code); else register() }
  const onScan = useCallback((text: string) => { setCamera(false); validateMember(text) }, [])
  const switchTab = (next: 'member' | 'visitor') => { setTab(next); setResult(null); setNotice(null); if (next === 'member') focus() }

  const subject = result?.kind === 'member' ? result.data.subject : null
  const blockReason = result?.kind === 'member'
    ? (result.data.accessBlock ? `${result.data.accessBlock.count} parcela(s) de anuidade em atraso — encaminhar à secretaria.` : subject?.status !== 'ACTIVE' ? 'Cadastro não está ativo.' : '')
    : result?.kind === 'visitor' ? (result.data.visitor.blocked ? 'Visitante bloqueado.' : !result.data.visitor.active ? 'Visitante inativo.' : !result.data.invitations.length ? 'Sem convite válido.' : result.data.seasonQuota?.available <= 0 ? 'Cota de entradas da temporada esgotada.' : '') : ''

  return <div className="gate">
    <header className="gate__bar"><div className="gate__brand"><img src="/cisne222.png" alt="" /><div><strong>Portaria</strong><span>Clube Ser Cisne</span></div></div><div className="gate__user"><RoleSwitcher /><span>{user?.name}</span><button type="button" className="gate__logout" onClick={logout} aria-label="Sair"><LogOut size={18} /> Sair</button></div></header>
    <main className="gate__main">
      <nav className="gate__tabs" aria-label="Tipo de entrada"><button type="button" className={tab === 'member' ? 'active' : ''} onClick={() => switchTab('member')}><ScanLine size={18} /> Sócio</button><button type="button" className={tab === 'visitor' ? 'active' : ''} onClick={() => switchTab('visitor')}><UserRoundCheck size={18} /> Visitante</button></nav>
      {tab === 'member'
        ? <form className="gate__reader" onSubmit={submitMember}><label htmlFor="gate-code">Passe a carteirinha no leitor, use a câmera ou digite o número</label><div className="gate__reader-row"><input id="gate-code" ref={input} autoFocus autoComplete="off" value={code} onChange={e => setCode(e.target.value)} placeholder="006206.00" disabled={busy} /><button type="submit" disabled={busy || !code.trim()}>Validar</button></div><button type="button" className="gate__camera" onClick={() => setCamera(true)}><Camera size={20} /> Ler pela câmera</button></form>
        : <form className="gate__reader" onSubmit={validateVisitor}><label htmlFor="gate-cpf">CPF do visitante</label><div className="gate__reader-row"><input id="gate-cpf" autoFocus inputMode="numeric" autoComplete="off" value={cpf} onChange={e => setCpf(e.target.value)} placeholder="000.000.000-00" disabled={busy} /><button type="submit" disabled={busy || !cpf.trim()}>Buscar</button></div></form>}
      {notice && <div className={`gate__notice gate__notice--${notice.tone}`} role="status">{notice.tone === 'ok' ? <CheckCircle size={20} /> : <XCircle size={20} />}{notice.text}</div>}
      {result && <section className={`gate__result ${allowed ? 'gate__result--ok' : 'gate__result--denied'}`} aria-live="polite">
        <div className="gate__photo">{photo ? <img src={photo} alt="Foto" /> : <UserRound size={64} aria-label="Sem foto" />}</div>
        <div className="gate__who">{result.kind === 'member'
          ? <><h2>{result.data.person.fullName}</h2><p>{subject.type} · {subject.category}{subject.holderName ? ` · Titular: ${subject.holderName}` : ''}</p><p className="gate__meta">Matrícula {subject.registrationNumber}{subject.cardCode ? ` · Carteirinha ${subject.cardCode}` : ''} · {methodLabel[result.data.method] || ''}</p></>
          : <><h2>{result.data.visitor.person.fullName}</h2><p>Visitante{result.data.sponsor ? ` · Convidado de ${result.data.sponsor}` : ''}</p><p className="gate__meta">CPF {result.data.visitor.person.cpf}{result.data.seasonQuota ? ` · ${result.data.seasonQuota.available} de ${result.data.seasonQuota.limit} entradas restantes na temporada` : ''}</p></>}
          <strong className="gate__verdict">{allowed ? 'LIBERADO' : 'NÃO LIBERADO'}</strong>{!allowed && blockReason && <p className="gate__reason">{blockReason}</p>}
          {allowed && <button type="button" className="gate__register" onClick={register} disabled={busy}><CheckCircle size={22} /> Registrar entrada</button>}
          {allowed && tab === 'member' && <small className="gate__hint">Enter com o campo vazio também registra.</small>}
        </div>
      </section>}
      <section className="gate__today"><h2>Entradas de hoje <span>{events.length}</span></h2>{events.length ? <ul>{events.slice(0, 30).map(event => <li key={event.id}><time>{time(event.occurredAt)}</time><strong>{event.person.fullName}</strong><span>{event.person.member?.category?.name || 'Visitante'} · {methodLabel[event.method] || event.method}</span></li>)}</ul> : <p>Nenhuma entrada registrada hoje.</p>}</section>
    </main>
    {camera && <Suspense fallback={null}><Scanner onResult={onScan} onClose={() => { setCamera(false); focus() }} /></Suspense>}
  </div>
}
