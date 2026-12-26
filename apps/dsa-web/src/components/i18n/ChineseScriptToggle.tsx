import type React from 'react';
import { useSyncExternalStore } from 'react';
import { useUiLanguage } from '../../contexts/UiLanguageContext';
import { startTraditionalConversion } from '../../i18n/traditionalDom';
import { cn } from '../../utils/cn';
import { getChineseScript, setChineseScript, subscribeChineseScript } from '../../utils/chineseScript';

type ChineseScriptToggleVariant = 'default' | 'nav' | 'rail';

interface ChineseScriptToggleProps {
  variant?: ChineseScriptToggleVariant;
  collapsed?: boolean;
  triggerClassName?: string;
  labelClassName?: string;
}

/** Switch the Chinese UI between Simplified and Traditional. Shown only while the UI is in Chinese. */
export const ChineseScriptToggle: React.FC<ChineseScriptToggleProps> = ({
  variant = 'default',
  collapsed = false,
  triggerClassName,
  labelClassName,
}) => {
  const { language } = useUiLanguage();
  const script = useSyncExternalStore(subscribeChineseScript, getChineseScript, () => 'hans' as const);

  if (language !== 'zh') {
    return null;
  }

  const isTraditional = script === 'hant';
  const onClick = () => {
    if (isTraditional) {
      setChineseScript('hans');
      // Converted text cannot be restored in place; reload to render the original Simplified copy.
      window.location.reload();
      return;
    }
    setChineseScript('hant');
    void startTraditionalConversion();
  };

  // Labels are fixed per script so the in-place converter never rewrites them.
  const shortLabel = isTraditional ? '简' : '繁';
  const longLabel = isTraditional ? '切换为简体' : '切換為繁體';
  const isRail = variant === 'rail';
  const isNav = variant === 'nav';

  return (
    <button
      type="button"
      data-no-convert=""
      onClick={onClick}
      aria-label={longLabel}
      className={cn(
        triggerClassName
          ? triggerClassName
          : isRail
            ? 'flex h-[var(--nav-item-height)] w-full items-center justify-center rounded-2xl border border-transparent px-2 text-sm leading-none text-secondary-text transition-all hover:bg-[var(--nav-hover-bg)] hover:text-foreground'
            : isNav
              ? 'group relative flex h-12 w-full select-none items-center gap-3 rounded-[1.35rem] border border-transparent px-4 text-sm text-secondary-text transition-all duration-300 hover:bg-hover hover:text-foreground'
              : 'inline-flex h-10 min-w-10 items-center justify-center rounded-xl border border-border/70 bg-card/80 px-3 text-sm text-secondary-text shadow-soft-card transition-colors hover:bg-hover hover:text-foreground',
        isNav && collapsed ? 'justify-center px-2' : ''
      )}
    >
      <span className={cn('inline-flex h-5 w-5 shrink-0 items-center justify-center font-semibold', isRail ? 'h-[18px] w-[18px]' : '')}>{shortLabel}</span>
      {isNav && !collapsed ? <span className={labelClassName ?? 'truncate text-[1.02rem] font-medium'}>{longLabel}</span> : null}
    </button>
  );
};
