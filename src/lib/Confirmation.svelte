<script lang="ts">
  import { onMount } from 'svelte';
  import type { Confirmation } from './types';
  export let request: Confirmation;
  export let answer: (approved: boolean) => void;
  let dialog: HTMLDialogElement;
  let cancel: HTMLButtonElement;
  let answered = false;

  function finish(approved: boolean) {
    if (answered) return;
    answered = true;
    dialog.close();
    answer(approved);
  }
  onMount(() => {
    dialog.showModal();
    cancel.focus();
    return () => dialog.close();
  });
</script>

<dialog bind:this={dialog} aria-labelledby="confirm-title" aria-describedby="confirm-detail"
  oncancel={(e) => { e.preventDefault(); finish(false); }}>
  <h2 id="confirm-title">{request.title}</h2>
  <p id="confirm-detail">{request.detail}</p>
  <div class="row">
    <span class="space"></span>
    <button bind:this={cancel} onclick={() => finish(false)}>Cancel</button>
    <button class="danger" onclick={() => finish(true)}>{request.action}</button>
  </div>
</dialog>
