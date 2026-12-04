import { invoke, router } from '@forge/bridge';

export async function invokeResolver<T>(
  functionKey: string,
  payload?: Record<string, unknown>
): Promise<T> {
  const response = await invoke<T | { body: T }>(functionKey, payload);
  if (typeof response === 'object' && response !== null && 'body' in response) {
    return (response as { body: T }).body;
  }
  return response as T;
}

export async function openExternalUrl(rawUrl: string): Promise<void> {
  const cleanUrl = rawUrl.trim();
  if (!cleanUrl) {
    return;
  }
  try {
    await router.open(cleanUrl);
  } catch {
    window.open(cleanUrl, '_blank', 'noopener,noreferrer');
  }
}

export function formatTimestampSec(sec: number | null | undefined): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) {
    return '00:00';
  }
  const whole = Math.floor(sec);
  const mins = Math.floor(whole / 60);
  const rem = whole % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export function triggerBase64Download(
  base64Content: string,
  fileName: string,
  mimeType: string
): void {
  const binary = atob(base64Content);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
