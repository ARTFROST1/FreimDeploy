/**
 * Submits GitHub's App-creation manifest as a plain HTML form POST (task П3
 * requirement 1) — `https://github.com/settings/apps/new` is a browser page,
 * not a JSON API, so this has to be a real top-level navigation, not fetch.
 */
export function submitManifestForm(createUrl: string, manifest: Record<string, unknown>): void {
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = createUrl;
  form.style.display = 'none';

  const input = document.createElement('input');
  input.type = 'hidden';
  input.name = 'manifest';
  input.value = JSON.stringify(manifest);
  form.appendChild(input);

  document.body.appendChild(form);
  form.submit();
}
