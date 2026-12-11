<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Menu } from '@tauri-apps/api/menu';

import { useQuoteStore } from '@/stores/quote';
import { useWatchlistStore } from '@/stores/watchlist';
import { useSettingsStore, SETTING_CHANGED_EVENT, type SettingChangedPayload } from '@/stores/settings';
import { formatPrice } from '@/utils/format';
import { remarkKey, readRemarks } from '@/utils/stockRemark';
import WindowResizeHandle from '@/components/common/WindowResizeHandle.vue';

const quoteStore = useQuoteStore();
const watchlist = useWatchlistStore();
const settings = useSettingsStore();
const paused = ref(false);
const page = ref(0);
let cycleTimer: ReturnType<typeof setInterval> | null = null;
const groupName = computed(() => watchlist.groups.find(g => g.id === watchlist.activeGroupId)?.name ?? '全部');
const groupFlash = ref(false);
let groupTimer: ReturnType<typeof setTimeout> | undefined;
watch(() => watchlist.activeGroupId, () => {
  page.value = 0;
  groupFlash.value = true;
  if (groupTimer) clearTimeout(groupTimer);
  groupTimer = setTimeout(() => { groupFlash.value = false; }, 1200);
});
let unlistenSettings: UnlistenFn | null = null;
let contextMenu: Promise<Menu> | null = null;

const initFailed = ref(false);

onMounted(async () => {
  try {
    await startSettingsListen();
    if (!await settings.fetchSettings()) throw new Error(settings.error || '加载悬浮窗设置失败');
    settings.applyTheme(settings.theme);
    await watchlist.fetchWatchlist();
    await quoteStore.startListening();
    await invoke('resize_ticker_window', { visibleRows: Math.max(1, visibleItems.value.length) });
    startCycle();
  } catch (e) {
    initFailed.value = true;
    console.error('[TickerBar] init failed:', e);
  }
});

onUnmounted(() => {
  quoteStore.stopListening();
  if (cycleTimer) clearInterval(cycleTimer);
  if (unlistenSettings) unlistenSettings();
  if (groupTimer) clearTimeout(groupTimer);
  void contextMenu?.then(menu => menu.close()).catch(console.error);
});

/// The main window and this ticker are separate WebViews with independent
/// Pinia stores.  Any setting that changes how the ticker looks (theme,
/// single-color mode, text color, …) is broadcast as `setting-changed` from
/// the window that owns the settings dialog; we apply it here directly.
async function startSettingsListen() {
  if (unlistenSettings) return;
  unlistenSettings = await listen<SettingChangedPayload>(SETTING_CHANGED_EVENT, (event) => {
    const { key, value } = event.payload;
    settings.applyRemoteSetting(key, value);
  });
}

function startCycle() {
  if (cycleTimer) clearInterval(cycleTimer);
  cycleTimer = null;
  if (settings.tickerDisplayMode !== 'carousel') return;
  cycleTimer = setInterval(() => {
    const step = Math.min(settings.tickerPageSize, tickerItems.value.length);
    if (!paused.value && tickerItems.value.length > step) {
      page.value = (page.value + step) % tickerItems.value.length;
    }
  }, 3000);
}

const tickerItems = computed(() =>
  watchlist.items.map(item => {
    const q = quoteStore.getQuote(item.code, item.market);
    return {
      name: item.name,
      code: item.code,
      market: item.market,
      price: q?.price ?? null,
      changePct: q?.change_pct ?? null,
    };
  })
);

const visibleItems = computed(() => {
  const items = tickerItems.value;
  if (items.length === 0) return [];
  if (settings.tickerDisplayMode === 'fixed') return items;
  const count = Math.min(settings.tickerPageSize, items.length);
  const result = [];
  for (let i = 0; i < count; i++) {
    result.push(items[(page.value + i) % items.length]);
  }
  return result;
});

watch(
  () => [settings.tickerDisplayMode, settings.tickerPageSize, tickerItems.value.length] as const,
  () => {
    page.value = 0;
    startCycle();

  },
  { immediate: true, flush: 'post' },
);

let hoverTimer: ReturnType<typeof setTimeout> | null = null;
let hoverGeneration = 0;
function hideRemark() {
  hoverGeneration++;
  if (hoverTimer) clearTimeout(hoverTimer);
  hoverTimer = null;
  void invoke('hide_ticker_remark').catch(console.error);
}
function hoverRemark(item: { code: string; market: string; name: string }) {
  hideRemark();
  const generation = hoverGeneration;
  hoverTimer = setTimeout(async () => {
    try {
      const remarks = await readRemarks();
      if (generation !== hoverGeneration) return;
      const remark = remarks[remarkKey(item.code, item.market)];
      if (remark?.trim()) await invoke('show_ticker_remark', { title: item.name, remark });
    } catch (error) { console.error('显示备注失败', error); }
  }, 3000);
}
onUnmounted(hideRemark);
watch(() => watchlist.activeGroupId, hideRemark);
const retryHintVisible = ref(false);

// ── Single-color (stealth) mode ──
// When enabled, every ticker text element uses one user-chosen color instead
// of the default up-red / down-green, making the floating bar look
// unobtrusive at a glance.
// Implemented as a root class + CSS custom property rather than inline
// styles on each span: a single declaration covers name/price/change/na and
// reliably wins over the `.up` / `.down` tone classes.
const monoStyle = computed(() =>
  settings.tickerSingleColor
    ? { '--ticker-mono-color': settings.tickerTextColor }
    : {}
);

function priceTone(changePct: number | null): string {
  if (settings.tickerSingleColor || changePct === null) return '';
  return changePct >= 0 ? 'up' : 'down';
}

// ── Dragging ──
// Uses Tauri's startDragging() API (Win32 DefWindowProc) for smooth
// OS-level window dragging on both Windows 10 and 11.
// Position is auto-saved by the Rust WindowEvent::Moved handler in lib.rs.
// Click vs drag detection via mousemove threshold:
// - Click (mouse moves <3px): @click fires → opens main window
// - Drag (mouse moves ≥3px): startDragging() triggers OS drag → @click does NOT fire
//   because startDragging() enters a Win32 modal drag loop that consumes mouseup.
//   Document-level mousemove listener ensures we catch fast mouse movements
//   that leave the ticker bar element.

let isDragging = false;

function onMouseDown(e: MouseEvent) {
  if (e.button !== 0) return;
  isDragging = false;
  if (initFailed.value) {
    return;
  }
  const startX = e.clientX;
  const startY = e.clientY;

  const onMouseMove = (ev: MouseEvent) => {
    if (isDragging) return;
    if (Math.abs(ev.clientX - startX) > 3 || Math.abs(ev.clientY - startY) > 3) {
      isDragging = true;
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      getCurrentWindow().startDragging().catch((err) => {
        console.error('[TickerBar] startDragging failed:', err);
      });
    }
  };

  const onMouseUp = () => {
    document.removeEventListener('mousemove', onMouseMove);
    document.removeEventListener('mouseup', onMouseUp);
  };

  document.addEventListener('mousemove', onMouseMove);
  document.addEventListener('mouseup', onMouseUp);
}

async function handleClick() {
  if (isDragging) return;
  if (initFailed.value) {
    if (cycleTimer) { clearInterval(cycleTimer); cycleTimer = null; }
    if (unlistenSettings) { unlistenSettings(); unlistenSettings = null; }
    quoteStore.stopListening();

    initFailed.value = false;
    retryHintVisible.value = true;
    try {
      await startSettingsListen();
      if (!await settings.fetchSettings()) throw new Error(settings.error || '加载悬浮窗设置失败');
      settings.applyTheme(settings.theme);
      await watchlist.fetchWatchlist();
      await quoteStore.startListening();
      startCycle();
      retryHintVisible.value = false;
    } catch (e) {
      initFailed.value = true;
      retryHintVisible.value = false;
      console.error('[TickerBar] retry failed:', e);
    }
    return;
  }
  await invoke('show_main_window').catch((e) => { console.error('[TickerBar] show_main_window failed:', e); });
}

/// 打开「快速自选」面板 —— 不用切到主界面就能搜索添加自选股、或把手头的自选直接删掉。
/// 面板是一个独立的可聚焦窗口（悬浮窗本身是 WS_EX_NOACTIVATE，拿不到键盘焦点，
/// 没法在上面直接放输入框），它的位置由后端贴着本窗口计算。
function openQuickAdd() {
  invoke('open_ticker_quick_add').catch((e) => {
    console.error('[TickerBar] open_ticker_quick_add failed:', e);
  });
}
async function showContextMenu() {
  try {
    contextMenu ??= Menu.new({ items: [
      { id: 'ticker-quick-add', text: '快速自选', action: openQuickAdd },
      { id: 'ticker-display-settings', text: '展示设置', action: () => {
        void invoke('open_navigation', { destination: 'settings:ticker' }).catch(error => {
          console.error('[TickerBar] display settings failed:', error);
        });
      } },
    ] });
    const menu = await contextMenu;
    await menu.popup(undefined, getCurrentWindow());
  } catch (error) {
    contextMenu = null;
    console.error('[TickerBar] context menu failed:', error);
  }
}
</script>

<template>
  <div
    class="ticker-bar"
    :class="{ mono: settings.tickerSingleColor, fixed: settings.tickerDisplayMode === 'fixed' }"
    :style="monoStyle"
    role="button"
    tabindex="0"
    :aria-label="`${groupName}分组，点击显示主界面`"
    :title="`当前分组：${groupName} · 右键快速自选或调整展示`"
    @keydown.enter="handleClick"
    @keydown.space.prevent="handleClick"
    @mousedown="onMouseDown"
    @mouseenter="paused = true"
    @mouseleave="paused = false; hideRemark()"
    @contextmenu.prevent.stop="showContextMenu"
    @wheel.stop
    @click="handleClick"
  >
    <div class="ticker-items">
    <div v-if="groupFlash" class="ticker-empty">当前分组 · {{ groupName }}</div>
    <template v-else-if="initFailed">
      <div class="ticker-row ticker-error-row">
        <span class="ticker-error-text" :title="'点击重试'">Bull Arrives</span>
        <span class="ticker-retry-hint">· 点击重试</span>
      </div>
    </template>
    <template v-else-if="retryHintVisible">
      <div class="ticker-row ticker-error-row">
        <span class="ticker-error-text">重连中...</span>
      </div>
    </template>
    <template v-else-if="visibleItems.length > 0">
      <div v-for="item in visibleItems" :key="item.code" class="ticker-row" @mouseenter="hoverRemark(item)" @mouseleave="hideRemark">
        <span class="ticker-name">{{ item.name }}</span>
        <span
          v-if="item.price !== null"
          class="ticker-price tabular-nums"
          :class="priceTone(item.changePct)"
        >{{ formatPrice(item.price) }}</span>
        <span v-else class="ticker-na">--</span>
        <span
          v-if="item.changePct !== null"
          class="ticker-change tabular-nums"
          :class="priceTone(item.changePct)"
        >{{ item.changePct >= 0 ? '+' : '' }}{{ item.changePct.toFixed(2) }}%</span>
      </div>
    </template>
    <div v-else class="ticker-empty">暂无自选</div>
    </div>
    <button
      v-if="!initFailed"
      class="ticker-add"
      type="button"
      title="快速自选：搜索添加 / 直接删除（不打开主界面）"
      aria-label="快速自选"
      @mousedown.stop
      @keydown.stop
      @click.stop="openQuickAdd"
    >＋</button>
    <WindowResizeHandle />
  </div>
</template>

<style scoped>
.ticker-bar {
  position: relative;
  width: 100%;
  height: 100%;
  background: transparent;
  display: flex;
  flex-direction: column;
  justify-content: center;
  user-select: none;
  cursor: grab;
  overflow: hidden;
  padding: var(--space-1) var(--space-2);
  /* 自选与拉伸各占一个热区，窄窗也不会叠在一起。 */
  padding-right: 50px;
  transition: background var(--transition-fast);
}
.ticker-bar:hover {
  background: rgba(255, 255, 255, 0.03);
}
.ticker-items {
  display: flex;
  flex-direction: column;
  justify-content: safe center;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
}
.ticker-bar.fixed .ticker-items {
  justify-content: flex-start;
}
.ticker-row {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: var(--space-1);
  line-height: 1.4;
}
.ticker-name {
  flex: 1;
  min-width: 0;
  color: var(--color-text-primary);
  font-size: var(--text-xs);
  font-weight: var(--font-weight-medium);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ticker-price {
  flex-shrink: 0;
  font-weight: var(--font-weight-semibold);
  font-size: var(--text-xs);
  font-family: var(--font-mono);
  width: 46px;
  text-align: right;
  color: var(--color-text-primary);
}
.ticker-na {
  flex-shrink: 0;
  color: var(--color-text-tertiary);
  font-size: var(--text-xs);
  font-family: var(--font-mono);
  width: 46px;
  text-align: right;
}
.ticker-change {
  flex-shrink: 0;
  font-size: var(--text-xs);
  font-family: var(--font-mono);
  width: 48px;
  text-align: right;
}
.up { color: var(--color-up); }
.down { color: var(--color-down); }

/* ── Single-color (stealth) mode ──
   Overrides every text color (including .up/.down) with one flat color.
   Placed last so it wins on equal specificity. */
.ticker-bar.mono .ticker-name,
.ticker-bar.mono .ticker-price,
.ticker-bar.mono .ticker-change,
.ticker-bar.mono .ticker-na,
.ticker-bar.mono .ticker-empty,
.ticker-bar.mono .up,
.ticker-bar.mono .down {
  color: var(--ticker-mono-color, var(--color-text-primary));
}
.ticker-empty {
  color: var(--color-text-tertiary);
  font-size: var(--text-xs);
  text-align: center;
  width: 100%;
}
.ticker-error-row {
  justify-content: center;
}
.ticker-error-text {
  color: var(--color-text-tertiary);
  font-size: var(--text-xs);
  font-weight: var(--font-weight-medium);
  letter-spacing: 0.05em;
}
.ticker-retry-hint {
  color: var(--color-warning);
  font-size: var(--text-xs);
}

/* ── 快速自选入口 ──
   默认隐藏且不接收点击：悬浮条整条都是「点击打开主界面」的热区，
   一个看不见但可点的按钮会造成误触。只在鼠标悬停时露出来。 */
.ticker-add {
  position: absolute;
  top: 50%;
  right: 27px;
  transform: translateY(-50%);
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-tertiary);
  font-size: var(--text-xs);
  line-height: 1;
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--transition-fast), background var(--transition-fast),
    color var(--transition-fast);
}
.ticker-bar:hover .ticker-add,
.ticker-bar:focus-within .ticker-add {
  opacity: 1;
  pointer-events: auto;
}
.ticker-add:focus-visible {
  outline: 2px solid currentColor;
}
.ticker-add:hover {
  background: var(--color-accent-dim);
  color: var(--color-accent);
}
</style>
