<script lang="ts">
  import type { AppSettings, AppState, Confirmation, ProviderConfig, WebsiteIconSnapshot } from './types';
  import { createSearch, emptyFilters, matches } from './filter';
  import Filters from './Filters.svelte';
  import ProviderIcon from './ProviderIcon.svelte';
  export let ask: (request: Confirmation) => Promise<boolean>;
  let menu = '';
  export let s: AppSettings;
  export let byId: ReadonlyMap<string, ProviderConfig>;
  export let tabs: ProviderConfig[];
  export let save: (patch: Partial<AppSettings>) => Promise<boolean>;
  export let change: (task: () => Promise<AppState>) => Promise<boolean>;
  export let choose: (id: string) => Promise<void>;
  export let icons: WebsiteIconSnapshot['icons'];
  const observer = new IntersectionObserver((entries) => {
    const ids = entries.filter(e => e.isIntersecting).map(e => (e.target as HTMLElement).dataset.id!);
    if (ids.length) void window.aiSwitchboard.requestIcons(ids).catch(console.warn);
  });
  function observe(node: HTMLElement) {
    observer.observe(node);
    return { destroy: () => observer.unobserve(node) };
  }
  let query = '',
    group = 'All',
    adding = false,
    name = '',
    website = '',
    filters = { ...emptyFilters };
  const search = createSearch();
  $: matchesQuery = search(query);
  $: enabledIds = new Set(s.enabled);
  $: favoriteIds = new Set(s.favorites);
  $: recent = s.recentProviderIds.map(id => byId.get(id)).filter(p => !!p);
  $: rows = (group === 'Recent' ? recent : group === 'Enabled' ? tabs : s.providers).filter(
    (p) =>
      (group !== 'Favorites' || favoriteIds.has(p.id)) &&
      (group !== 'Disabled' || !enabledIds.has(p.id)) &&
      (group !== 'Custom' || !p.isBuiltin) &&
      matches(p, filters) && matchesQuery(p)
  );
  const toggle = (list: string[], id: string) =>
    list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
  function move(id: string, d: number) {
    const position = tabs.findIndex(p => p.id === id);
    const neighbor = tabs[position + d];
    if (position < 0 || !neighbor) return;
    const order = [...s.enabled],
      i = order.indexOf(id),
      j = order.indexOf(neighbor.id);
    if (i < 0 || j < 0) return;
    [order[i], order[j]] = [order[j], order[i]];
    void save({ enabled: order });
  }
  async function add() {
    const id = 'custom-' + crypto.randomUUID().replaceAll('-', '');
    const p = {
      id,
      name,
      website,
      url: website,
      category: 'Custom',
      internalHosts: [],
      bestFor: [],
      isBuiltin: false
    };
    if (await save({ providers: [...s.providers, p], enabled: [...s.enabled, id] })) {
      name = website = query = '';
      filters = { ...emptyFilters };
      group = 'Custom';
      adding = false;
    }
  }
  async function remove(id: string) {
    if (await ask({ title: 'Remove this service?', action: 'Remove', detail: 'The service will leave your library. Website data will stay in the shared browser.' }))
      void save({
        providers: s.providers.filter((p) => p.id !== id),
        enabled: s.enabled.filter((x) => x !== id),
        favorites: s.favorites.filter((x) => x !== id)
      });
  }
</script>

<div class="library">
  <div class="row">
    <h2>AI Library</h2>
    <small>{rows.length} services</small><span class="space"></span>
    <button class="primary" onclick={() => (adding = !adding)}>{adding ? 'Cancel' : '+ Add website'}</button>
  </div>
  {#if adding}
    <form
      class="row"
      onsubmit={(e) => {
        e.preventDefault();
        void add();
      }}
    >
      <input placeholder="Service name" required maxlength="80" bind:value={name} />
      <input class="space" placeholder="https://…" required type="url" bind:value={website} />
      <button class="primary">Add and enable</button>
    </form>
  {/if}
  <div class="row filters">
    <input
      type="search"
      class="space"
      placeholder="Search names, sites, categories or skills…"
      bind:value={query}
    />
    <Filters rows={s.providers} value={filters} update={(v) => (filters = v)} />
    <button
      onclick={() => {
        filters = { ...emptyFilters };
        query = '';
        group = 'All';
      }}>Reset</button
    >
  </div>
  <div class="row">
    {#each ['All', 'Recent', 'Favorites', 'Enabled', 'Disabled', 'Custom'] as label}
      <button class:active={group === label} onclick={() => (group = label)}>{label}</button>
    {/each}
    <span class="space"></span><small
      >{group === 'Enabled'
        ? 'Use ↑ and ↓ to reorder the toolbar.'
        : 'Select Enabled to reorder services.'}</small
    >
  </div>
  <div class="grid">
    {#each rows as p (p.id)}
      {@const enabled = enabledIds.has(p.id)}
      {@const favorite = favoriteIds.has(p.id)}
      <article use:observe data-id={p.id}>
        <div class="row">
          <span class="provider-icon"><ProviderIcon src={icons[p.id]?.src} /></span>
          <div class="space truncate">
            <b>{p.name}</b><small title={p.url}>{p.url.replace('https://', '')}</small>
          </div>
          <button
            class:star={favorite}
            aria-pressed={favorite}
            title="Favorite"
            onclick={() => save({ favorites: toggle(s.favorites, p.id) })}>{favorite ? '★' : '☆'}</button
          >
          <button
            class:active={enabled}
            aria-pressed={enabled}
            onclick={() => save({ enabled: toggle(s.enabled, p.id) })}
            >{enabled ? '✓ Enabled' : '+ Enable'}</button
          >
        </div>
        <div class="tags">
          {p.category} · {p.pricing ?? 'Pricing unknown'} · {p.privacy
            ? 'Privacy: ' + p.privacy
            : 'Privacy unknown'} · {p.loginRequired === undefined
            ? 'Login unknown'
            : p.loginRequired
              ? 'Login required'
              : 'No login'}
        </div>
        <small>{p.bestFor.join(' · ') || p.description || ''}</small>
        <div class="row actions">
          {#if enabled}
            <button onclick={() => choose(p.id)}>Open ↗</button>
            {#if group === 'Enabled'}
              <button disabled={tabs[0]?.id === p.id} title="Move earlier" onclick={() => move(p.id, -1)}
                >↑</button
              >
              <button disabled={tabs.at(-1)?.id === p.id} title="Move later" onclick={() => move(p.id, 1)}
                >↓</button
              >
            {/if}
          {/if}
          <span class="space"></span>
          {#if !p.isBuiltin}<button onclick={() => remove(p.id)}>Remove</button>{/if}
          {#if menu === p.id}
            <button onclick={() => change(() => window.aiSwitchboard.clearData('site-cache', p.id))}>Clear cache</button>
            <button class="danger" onclick={() => change(() => window.aiSwitchboard.clearData('site', p.id))}>Clear site data</button>
          {/if}
          <button title={'Manage data for ' + p.name} aria-expanded={menu === p.id}
            onclick={() => menu = menu === p.id ? '' : p.id}>•••</button>
        </div>
      </article>
    {:else}<p>No services match. Try resetting the filters.</p>{/each}
  </div>
</div>
