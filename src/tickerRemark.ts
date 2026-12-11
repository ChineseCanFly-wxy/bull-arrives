import { listen } from '@tauri-apps/api/event';
void listen<{ title: string; remark: string }>('ticker-remark-content', ({ payload }) => {
  document.getElementById('title')!.textContent = payload.title;
  document.getElementById('remark')!.textContent = payload.remark;
});
