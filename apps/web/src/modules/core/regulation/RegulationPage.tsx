import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { ArrowLeft, BookOpen, ChevronDown, MessageCircle, Search, X } from 'lucide-react'
import { SECRETARIA_WHATSAPP_URL } from './contact'
import './regulation.css'

type Block = { kind: 'art' | 'clause' | 'item' | 'par' | 'sub' | 'letter' | 'p' | 'heading' | 'table' | 'sign'; label?: string; text: string; rows?: string[][] }
type Chapter = { title: string; hasForm?: boolean; blocks: Block[] }
type Regulation = { title: string; season: string; intro: string; chapters: Chapter[] }

// Sem acento e minúsculo, para a busca achar "piscina" em "PISCINAS" e "camping" em "Câmping".
const fold = (value: string) => value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
const sentenceCase = (value: string) => value.charAt(0) + value.slice(1).toLowerCase()

function splitTitle(title: string) {
  const [label, name] = title.includes(' – ') ? title.split(' – ', 2) : ['', title]
  return { label: label ? sentenceCase(label).replace(/ ([ivxl]+)$/, (_, n) => ' ' + n.toUpperCase()) : '', name: sentenceCase(name) }
}

function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>
  const folded = fold(text); const parts: ReactNode[] = []; let from = 0
  for (let at = folded.indexOf(query); at >= 0; at = folded.indexOf(query, at + query.length)) {
    parts.push(text.slice(from, at), <mark key={at}>{text.slice(at, at + query.length)}</mark>); from = at + query.length
  }
  parts.push(text.slice(from))
  return <>{parts}</>
}

function BlockView({ block, query }: { block: Block; query: string }) {
  if (block.kind === 'table' && block.rows) {
    const [head, ...rows] = block.rows
    return <div className="reg-table"><table><thead><tr>{head.map(cell => <th key={cell}>{cell}</th>)}</tr></thead><tbody>{rows.map(row => <tr key={row[0]}>{row.map((cell, i) => <td key={i}>{cell}</td>)}</tr>)}</tbody></table></div>
  }
  if (block.kind === 'heading') return <h3 className="reg-heading"><Highlight text={block.text} query={query} /></h3>
  return <p className={`reg-block reg-block--${block.kind}`}>{block.label && <strong>{block.label} </strong>}<Highlight text={block.text} query={query} /></p>
}

export function RegulationPage({ onBack }: { onBack: () => void }) {
  const [data, setData] = useState<Regulation | null>(null)
  const [error, setError] = useState('')
  const [open, setOpen] = useState<number | null>(null)
  const [search, setSearch] = useState('')
  // o JSON (≈65 KB) só é baixado quando o sócio abre o regulamento
  useEffect(() => { import('./regulamento.json').then(m => setData(m.default as Regulation)).catch(() => setError('Não foi possível carregar o regulamento.')) }, [])
  const query = fold(search.trim())
  const results = useMemo(() => {
    if (!data || query.length < 3) return []
    return data.chapters.flatMap((chapter, index) => {
      const blocks = chapter.blocks.filter(block => fold(`${block.label || ''} ${block.text}`).includes(query))
      return blocks.length ? [{ chapter, index, blocks }] : []
    })
  }, [data, query])

  return <main className="member-content reg-page">
    <button className="finance-back" onClick={onBack}><ArrowLeft size={18} /> Início</button>
    <span className="member-kicker">Guia do associado</span>
    <h1>Regulamento do clube</h1>
    {error && <p className="form-error" role="alert">{error}</p>}
    {!data && !error && <p className="reg-muted">Carregando o regulamento…</p>}
    {data && <>
      <section className="reg-intro"><BookOpen size={20} /><div><strong>Regulamento Geral · Temporada {data.season}</strong><p>{data.intro}</p></div></section>
      <label className="reg-search"><Search size={18} /><input type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder="Buscar: piscina, convite, pet, horário…" aria-label="Buscar no regulamento" />{search && <button aria-label="Limpar busca" onClick={() => setSearch('')}><X size={16} /></button>}</label>
      {query.length >= 3 ? <section className="reg-results" aria-live="polite">
        <p className="reg-muted">{results.length ? `${results.reduce((n, r) => n + r.blocks.length, 0)} trecho(s) em ${results.length} capítulo(s)` : 'Nada encontrado. Tente outra palavra.'}</p>
        {results.map(({ chapter, index, blocks }) => { const t = splitTitle(chapter.title); return <article key={index} className="reg-result">
          <button className="reg-result__title" onClick={() => { setSearch(''); setOpen(index); setTimeout(() => document.getElementById(`reg-ch-${index}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50) }}>{t.label && <small>{t.label}</small>}{t.name}</button>
          {blocks.map((block, i) => <BlockView key={i} block={block} query={query} />)}
        </article> })}
      </section> : <section className="reg-chapters">
        {data.chapters.map((chapter, index) => { const t = splitTitle(chapter.title); const isOpen = open === index; return <article key={index} id={`reg-ch-${index}`} className={`reg-chapter${isOpen ? ' open' : ''}`}>
          <button className="reg-chapter__head" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : index)}><span>{t.label && <small>{t.label}</small>}<strong>{t.name}</strong></span><ChevronDown size={18} /></button>
          {isOpen && <div className="reg-chapter__body">
            {chapter.blocks.map((block, i) => <BlockView key={i} block={block} query="" />)}
            {chapter.hasForm && <p className="reg-note">A ficha de adesão para preencher e assinar está disponível na secretaria do clube.</p>}
          </div>}
        </article> })}
      </section>}
      <a className="reg-contact" href={SECRETARIA_WHATSAPP_URL} target="_blank" rel="noopener noreferrer"><MessageCircle size={18} /> Dúvidas? Fale com a secretaria</a>
    </>}
  </main>
}
