<script lang="ts">
  import type { AppSettings, AppState, ProviderConfig } from './types';
  import wordmark from '../../assets/wordmark.png?url';
  import Filters from './Filters.svelte';
  export let s: AppSettings;
  export let state: AppState;
  export let tabs: ProviderConfig[];
  export let save: (patch: Partial<AppSettings>) => Promise<boolean>;
  export let change: (task: () => Promise<AppState>) => Promise<boolean>;
  export let notify: (message: string) => void;
  const api = window.aiSwitchboard;
  const protection = ['enabled', 'adguardEnabled', 'peterLoweEnabled'] as const;
  let css = s.css;
  let savedCss = s.css;
  $: if (s.css !== savedCss) {
    savedCss = s.css;
    css = s.css;
  }
  function task(job: () => Promise<unknown>) {
    return change(async () => {
      await job();
      return api.getState();
    });
  }
</script>

<div class="preferences">
  <h2>Settings</h2>
  <section>
    <h3>Workspace</h3>
    <div class="row">
      <label
        >Start with
        <select value={tabs.some(p => p.id === s.home) ? s.home : ''} onchange={(e) => save({ home: e.currentTarget.value })}>
          <option value="">First enabled service</option>
          {#each tabs as p}<option value={p.id}>{p.name}</option>{/each}
        </select>
      </label>
      <label
        ><input
          type="checkbox"
          checked={s.rememberLastVisitedProvider}
          onchange={(e) => save({ rememberLastVisitedProvider: e.currentTarget.checked })}
        />Resume last service instead</label
      >
      <label
        >Theme <select
          value={s.theme}
          onchange={(e) => save({ theme: e.currentTarget.value as 'dark' | 'light' })}
          ><option value="dark">Dark</option><option value="light">Light</option></select
        ></label
      >
    </div>
    <div class="row">
      <label
        >Keep pages in memory
        <select value={s.maxKeepAlive} onchange={(e) => save({ maxKeepAlive: +e.currentTarget.value })}>
          {#each [1, 2, 3, 5, 10, 0] as n}<option value={n}>{n || 'Unlimited'}</option>{/each}
        </select>
      </label><small>Older pages reload when reopened. Unsaved edits may be lost.</small>
    </div>
    <label
      ><input
        type="checkbox"
        checked={s.askWhereToSave}
        onchange={(e) => save({ askWhereToSave: e.currentTarget.checked })}
      />Ask where to save downloads</label
    >
    <small>Otherwise files go to data/downloads.</small>
  </section>
  <section>
    <h3>Catalog · {state.catalog.version ? 'v' + state.catalog.version : 'AI Switchboard Data'}</h3>
      <div class="row">
        <label
          >Check for updates <select
            value={s.updateDays}
            onchange={(e) => save({ updateDays: +e.currentTarget.value })}
          >
            {#each [0, 1, 3, 7, 30] as d}<option value={d}>{d ? 'Every ' + d + ' day(s)' : 'Manually'}</option
              >{/each}
          </select></label
        >
        <button onclick={() => change(api.refreshCatalog)}>Check now</button>
        <small>{state.catalog.checked ? new Date(state.catalog.checked).toLocaleString() : ''}</small>
      </div>
    <p>{state.catalog.message}</p>
    <label
      ><input
        type="checkbox"
        checked={s.enableNew}
        onchange={(e) => save({ enableNew: e.currentTarget.checked })}
      />Enable new services that match these filters</label
    >
    {#if s.enableNew}<div class="row">
        <Filters rows={s.providers} value={s.preferred} update={(preferred) => save({ preferred })} />
      </div>{/if}
  </section>
  <section>
    <h3>Protection</h3>
    <div class="row">
      {#each protection as key, i}
        <label
          ><input
            type="checkbox"
            checked={s.protection[key]}
            onchange={(e) => save({ protection: { ...s.protection, [key]: e.currentTarget.checked } })}
          />{['Block ads and trackers', 'AdGuard', 'Peter Lowe'][i]}</label
        >
      {/each}
      <button disabled={state.protection.updating} onclick={() => task(api.updateProtectionLists)}
        >Update lists</button
      >
    </div>
    <small
      >{state.protection.blockedRequests} blocked · {state.protection.adguardRules} rules · {state.protection
        .peterLoweDomains} domains {state.protection.lastError ?? ''}</small
    >
  </section>
  <section>
    <h3>Portable data</h3>
    <p>
      All websites use one browser profile. Older sign-ins remain in their original folders. You may need to
      sign in again.
    </p>
    <div class="row">
      <button onclick={() => change(() => api.clearData('cache'))}>Clear cache for all sites</button>
      <button class="danger" onclick={() => change(() => api.clearData('all'))}>Clear all browser data</button
      >
    </div>
    <div class="row">
      <button onclick={() => change(() => api.backup('export'))}>Export settings</button>
      <button onclick={() => change(() => api.backup('import'))}>Import settings</button>
      <button onclick={() => task(api.openDataFolder)}>Open data folder</button>
    </div>
    <small
      >Exports exclude the browser profile and last page URLs. Keep custom website addresses and CSS private.</small
    >
  </section>
  <section>
    <h3>Custom CSS</h3>
    <p>
      Applies on the next page load. Only use styles you trust. CSS can hide content or contact other servers.
    </p>
    <textarea aria-label="Custom CSS" rows="4" maxlength="50000" bind:value={css}></textarea>
    <button
      onclick={async () => {
        if (await save({ css })) notify('Saved. Reload the website to apply styles.');
      }}>Save styles</button
    >
  </section>
  <section class="about">
    <h3>About Me</h3>
    <img src={wordmark} alt="AI Switchboard" />
    <small>Version {state.version} · {s.providers.length} services</small>
    <small>{state.dataDirectory}</small>
    <a href="https://github.com/astran-107/AI-Switchboard-Desktop" target="_blank" rel="noopener noreferrer"
      title="Open AI Switchboard Desktop on GitHub in your default browser">
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 16 16" fill="currentColor">
        <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82A7.65 7.65 0 0 1 8 3.86c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
      </svg>
      AI Switchboard Desktop on GitHub
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="M9 2h5v5M14 2 7 9M6 3H3a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-3" />
      </svg>
    </a>
  </section>
</div>
