/**
 * Chrome on Android throws on `new Notification()`; only the service worker may show one there.
 * Use the registration everywhere it exists and fall back to the constructor on desktop without a SW.
 */
export async function notify(title: string, options: NotificationOptions): Promise<void> {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) await reg.showNotification(title, { icon: '/icon-192.png', ...options });
    else new Notification(title, options);
  } catch {
    // The in-page strip still shows the message
  }
}
