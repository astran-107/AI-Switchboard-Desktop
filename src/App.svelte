<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { AppState, AppSettings, WebsiteIconSnapshot } from './lib/types';
  import type { Confirmation } from './lib/types';
  import Confirm from './lib/Confirmation.svelte';
  import { surface } from './lib/theme';
  import logo from '../assets/icon.svg?url';
  import Library from './lib/Library.svelte';
  import Preferences from './lib/Preferences.svelte';
  import ProviderIcon from './lib/ProviderIcon.svelte';
  const api = window.aiSwitchboard;
  const overlay = new URLSearchParams(location.search).get('overlay');
  let page = overlay || 'library';
  let state: AppState;
  let icons: WebsiteIconSnapshot['icons'] = {};
  let question: Confirmation | undefined;
  let respond: (value: boolean) => void;
  function ask(request: Confirmation) {
    return new Promise<boolean>(resolve => {
      question = request;
      respond = value => { question = undefined; resolve(value); };
    });
  }
  let message = '',
    busy = false;
  let timer: ReturnType<typeof setTimeout>;
  let s: AppSettings;
  function applyState(next: AppState) {
    state = next;
    s = next.settings;
  }
  $: nav = state?.navigation;
  $: byId = new Map(s?.providers.map(p => [p.id, p]));
  $: tabs = s?.enabled.map(id => byId.get(id)).filter(p => !!p) ?? [];
  function notify(text: string) {
    message = text;
    clearTimeout(timer);
    timer = setTimeout(() => (message = ''), 6000);
  }
  async function run(task: () => Promise<unknown>) {
    try {
      await task();
    } catch (error) {
      notify(String(error));
    }
  }
  async function change(task: () => Promise<AppState>) {
    if (busy) return false;
    busy = true;
    try {
      applyState(await task());
      return true;
    } catch (error) {
      notify(String(error));
      await run(async () => { applyState(await api.getState()); });
      return false;
    } finally {
      busy = false;
    }
  }
  function save(patch: Partial<AppSettings>) {
    return change(() => api.saveSettings({ ...s, ...patch }));
  }
  function choose(id: string) {
    return run(async () => {
      state.navigation = await api.selectProvider(id);
      if (overlay) await api.closeSettingsOverlay();
    });
  }
  async function reveal() {
    await tick();
    document.querySelector('.provider-tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  onMount(() => {
    const off = [
      api.onNavigationState((n) => {
        if (state) {
          const switched = state.navigation.providerId !== n.providerId;
          state.navigation = n;
          if (switched) void reveal();
        }
      }),
      api.onSettingsRefresh(() =>
        run(async () => {
          applyState(await api.getState());
          await reveal();
        })
      ),
      api.onConfirm(request => run(async () => api.answerConfirm(await ask(request)))),
      api.onSettingsCloseRequested(() => {
        if (question) respond(false);
        else if (!busy) void run(api.closeSettingsOverlay);
      }),
      api.onProtectionStatus((status) => {
        if (state) state.protection = status;
      }),
      api.onDownloadEvent((d) =>
        notify(
          d.filename +
            ' · ' +
            d.state +
            (d.state === 'progress' && d.totalBytes
              ? ' ' + Math.round((100 * (d.receivedBytes ?? 0)) / d.totalBytes) + '%'
              : '')
        )
      ),
      api.onProviderStatus((e) => {
        if (e.message) notify(e.message);
      }),
      api.onWebsiteIcons((e) => {
        icons[e.id] = e.icon ?? undefined;
      })
    ];
    void run(async () => {
      applyState(await api.getState());
      if (!overlay && state.activeProviderId) await choose(state.activeProviderId);
      icons = (await api.getWebsiteIcons()).icons;
      await reveal();
    });
    return () => { clearTimeout(timer); off.forEach((f) => f()); };
  });
</script>

<div class:light={s?.theme === 'light'} class:overlay class="shell" style:--bg={surface[s?.theme ?? 'dark']}>
  {#if state && overlay}
    <section class="panel">
      <header>
        <strong class="brand"><img class="mark" src={logo} alt="" /> AI Switchboard</strong>
        <button class:active={page === 'library'} onclick={() => (page = 'library')}>AI Library</button>
        <button class:active={page === 'settings'} onclick={() => (page = 'settings')}>Settings</button>
        <span class="space"></span>
        <small>{tabs.length} enabled</small>
        <button disabled={busy} title="Close (Esc)" onclick={() => run(api.closeSettingsOverlay)}>✕</button>
      </header>
      <fieldset disabled={busy}>
        {#if page === 'library'}
          <Library {byId} {ask} {s} {tabs} {save} {choose} {icons} {change} />
        {:else}
          <Preferences {state} {s} {tabs} {save} {change} {notify} />
        {/if}
      </fieldset>
    </section>
  {:else if state}
    <header class="toolbar">
      <img class="mark" src={logo} alt="AI Switchboard" title="AI Switchboard" />
      <button title="Back (Alt+Left)" disabled={!nav.canGoBack} onclick={() => run(api.navigateBack)}
        >←</button
      >
      <button
        title="Forward (Alt+Right)"
        disabled={!nav.canGoForward}
        onclick={() => run(api.navigateForward)}>→</button
      >
      <button title="Home — open service homepage" aria-label="Home" disabled={!nav.providerId}
        onclick={() => run(api.navigateHome)}>
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round">
          <path d="M3 10 12 3l9 7v11h-6v-7H9v7H3Z" />
        </svg>
      </button>
      <button title="Refresh current page (Ctrl+R)" aria-label="Refresh" disabled={!nav.providerId || nav.isLoading}
        onclick={() => run(api.refreshActive)}>
        <svg aria-hidden="true" class:spin={nav.isLoading} width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <path d="M20 10a8 8 0 1 0 0 5M20 4v6h-6" />
        </svg>
      </button>
      <nav
        onwheel={(e) => {
          e.currentTarget.scrollLeft += e.deltaY;
        }}
      >
        {#each tabs as p (p.id)}
          <button
            class="provider-tab"
            class:active={nav.providerId === p.id}
            onclick={() => choose(p.id)}
            title={p.name}
          >
            <span class="provider-icon"><ProviderIcon src={icons[p.id]?.src} /></span>{p.name}
          </button>
        {/each}
      </nav>
      {#each ['out', 'reset', 'in'] as action, i}
        <button
          title={'Zoom ' + action}
          disabled={!nav.providerId}
          onclick={() => run(() => api.zoomProvider(nav.providerId!, action as 'out' | 'reset' | 'in'))}
          >{['−', nav.zoomPercent + '%', '+'][i]}</button
        >
      {/each}
      <button class="primary" onclick={() => run(() => api.openSettingsOverlay('library'))}>⊞ Library</button>
      <button title="Settings" onclick={() => run(() => api.openSettingsOverlay('settings'))}>⚙</button>
      <div class="grip"></div>
      <button title="Minimize" onclick={() => run(api.minimizeWindow)}>─</button>
      <button title="Maximize or restore" onclick={() => run(api.toggleMaximizeWindow)}>□</button>
      <button class="close" title="Close" onclick={() => run(api.closeWindow)}>✕</button>
    </header>
    {#if nav.providerId && nav.phase !== 'ready'}
      <main class="workspace" aria-live="polite">
        {#if nav.phase === 'loading'}
          <img class="loading-brand" src={logo} alt="" />
          <p>Opening {byId.get(nav.providerId)?.name}…</p>
        {:else}
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
            <circle cx="12" cy="12" r="10"/><path d="M12 6v8m0 2v2"/>
          </svg>
          <h2>{byId.get(nav.providerId)?.name} {nav.phase === 'crashed' ? 'stopped' : 'could not load'}</h2>
          <p>{nav.message}</p>
          <div class="row">
            <button class="primary" onclick={() => run(api.retryNavigation)}>Retry</button>
            <button onclick={() => run(api.navigateHome)}>Go home</button>
          </div>
        {/if}
      </main>
    {:else if !tabs.length}<div class="empty">
        <h2>Choose a service to begin</h2>
        <button class="primary" onclick={() => run(() => api.openSettingsOverlay('library'))}>Open AI Library</button>
      </div>{/if}
  {:else}
    <main class="workspace"><img class="loading-brand" src={logo} alt="AI Switchboard" /></main>
  {/if}
  {#if question}
    <Confirm request={question} answer={respond} />
  {:else if busy}
    <div role="status" class="toast">Working…</div>
  {/if}
  {#if message}<button class="toast" onclick={() => (message = '')}>{message}</button>{/if}
</div>
