<script lang="ts">
  import type { Filters, ProviderConfig } from './types';
  export let rows: ProviderConfig[];
  export let value: Filters;
  export let update: (v: Filters) => void;
  const keys = ['category', 'pricing', 'privacy'] as const;
</script>

{#each keys as key}
  <select
    aria-label={key}
    value={value[key]}
    onchange={(e) => update({ ...value, [key]: e.currentTarget.value })}
  >
    <option value=""
      >{key === 'category' ? 'All categories' : key === 'pricing' ? 'Any pricing' : 'Any privacy'}</option
    >
    {#each [...new Set(rows.map((p) => p[key]).filter(Boolean))].sort() as option}<option value={option}
        >{option}</option
      >{/each}
  </select>
{/each}
<select
  aria-label="Login"
  value={value.login}
  onchange={(e) => update({ ...value, login: e.currentTarget.value })}
>
  <option value="">Any login</option><option value="false">No login required</option><option value="true"
    >Login required</option
  >
</select>
