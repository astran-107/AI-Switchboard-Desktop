<script lang="ts">
  let { src }: { src?: string } = $props();
  let failed = $state<string>();
</script>

{#if src && src !== failed}
  <img {src} alt="" draggable="false" onerror={() => { failed = src; }} />
{:else}
  <svg aria-hidden="true" width="75%" height="75%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
    <circle cx="12" cy="12" r="9" />
    <ellipse cx="12" cy="12" rx="4" ry="9" />
    <path d="M3 12h18" />
  </svg>
{/if}
