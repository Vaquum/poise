import { esc } from '../ui/dom'

interface Webhook { repository: string, enabled: boolean, registered: boolean, receiving: boolean, error: string | null }
interface Status { available: boolean, webhooks: Webhook[] }

export function githubWebhooksSection(host: HTMLElement): { refresh(): Promise<void> } {
  let state: Status | null = null
  let pending = false
  let error = ''
  let repository = ''
  function draw(): void {
    host.innerHTML = `${error ? `<p role="alert" class="is-err">${esc(error)}</p>` : ''}
      ${state ? state.webhooks.map(hook => `<div class="set-row">
        <span>${esc(hook.repository)} · ${!hook.enabled ? 'Disabled' : hook.receiving ? 'Receiving updates' : hook.registered ? 'Waiting for first delivery' : 'Registration incomplete'}</span>
        <button type="button" data-repository="${esc(hook.repository)}" data-enabled="${!hook.enabled}" ${pending ? 'disabled' : ''}>${hook.enabled ? 'Disable' : 'Enable'}</button>
        ${hook.error ? `<p class="is-err">${esc(hook.error)}</p>` : ''}</div>`).join('') : '<p>Loading GitHub webhooks…</p>'}
      ${state?.available ? `<form data-webhook-form><label>Repository <input name="repository" placeholder="owner/repository" value="${esc(repository)}" required ${pending ? 'disabled' : ''}></label>
        <button type="submit" ${pending ? 'disabled' : ''}>Enable webhook</button></form><p class="fnote">Receive review updates directly from GitHub. Requires repository admin access.</p>`
        : state ? '<p>Webhook delivery requires an HTTPS Poise workspace.</p>' : ''}`
  }
  async function change(repo: string, enabled: boolean): Promise<void> {
    if (pending) return
    pending = true
    error = ''
    draw()
    try {
      const response = await fetch('/api/github-webhooks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repository: repo, enabled }) })
      const value = await response.json() as Status & { error?: string }
      if (!response.ok) throw new Error(value.error || `Poise answered ${response.status}`)
      state = value
      repository = ''
    } catch (cause) { error = (cause as Error).message }
    finally { pending = false; draw() }
  }
  host.addEventListener('input', event => { if (event.target instanceof HTMLInputElement) repository = event.target.value })
  host.addEventListener('submit', event => { event.preventDefault(); void change(repository.trim(), true) })
  host.addEventListener('click', event => {
    const button = (event.target as Element).closest<HTMLButtonElement>('button[data-repository]')
    if (button) void change(button.dataset.repository!, button.dataset.enabled === 'true')
  })
  return {
    async refresh() {
      try {
        const response = await fetch('/api/github-webhooks')
        if (!response.ok) throw new Error(`Could not read GitHub webhooks: Poise answered ${response.status}`)
        state = await response.json() as Status
      } catch (cause) { error = (cause as Error).message }
      draw()
    },
  }
}
