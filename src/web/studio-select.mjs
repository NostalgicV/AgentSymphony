import * as React from 'react';

const h = React.createElement;

function ChevronDownIcon({ open }) {
  return h('svg', {
    className: `st-select-caret ${open ? 'open' : ''}`,
    width: 13,
    height: 13,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
  }, h('path', { d: 'M4 6l4 4 4-4' }));
}

function CheckIcon() {
  return h('svg', {
    className: 'st-select-check',
    width: 13,
    height: 13,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
  }, h('path', { d: 'M3.5 8.5l3 3 6-6.5' }));
}

export function StudioSelect({
  value,
  options = [],
  onChange,
  placeholder = '请选择',
  ariaLabel,
  title,
  disabled = false,
  searchable = false,
  searchPlaceholder = '搜索名称…',
  variant = 'default', // 'default' | 'ghost'
  placement = 'bottom', // 'bottom' | 'top'
  footerAction = null, // { label, onClick }
  className = '',
}) {
  const [open, setOpen] = React.useState(false);
  const [activeIdx, setActiveIdx] = React.useState(0);
  const [searchQuery, setSearchQuery] = React.useState('');
  const rootRef = React.useRef(null);
  const searchInputRef = React.useRef(null);

  const selected = options.find(opt => opt.value === value);

  const visibleOptions = React.useMemo(() => {
    const q = searchable ? searchQuery.trim().toLowerCase() : '';
    if (!q) return options;
    return options.filter(opt => (
      String(opt.label || '').toLowerCase().includes(q)
      || String(opt.sub || '').toLowerCase().includes(q)
      || String(opt.searchText || '').toLowerCase().includes(q)
    ));
  }, [options, searchable, searchQuery]);

  React.useEffect(() => {
    if (!open) return;
    const onPointerDown = e => {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    };
    const onKeyDown = e => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    if (searchable) {
      setTimeout(() => searchInputRef.current?.focus(), 0);
    }
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, searchable]);

  React.useEffect(() => {
    setActiveIdx(0);
  }, [searchQuery]);

  const toggle = () => {
    if (disabled) return;
    setOpen(prev => {
      const next = !prev;
      if (next) {
        setSearchQuery('');
        const idx = Math.max(0, options.findIndex(o => o.value === value));
        setActiveIdx(idx);
      }
      return next;
    });
  };

  const selectOption = opt => {
    if (!opt || opt.disabled) return;
    setOpen(false);
    setSearchQuery('');
    if (opt.value !== value) onChange?.(opt.value);
  };

  const onMenuKeyDown = e => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (visibleOptions.length) setActiveIdx(i => (i + 1) % visibleOptions.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (visibleOptions.length) setActiveIdx(i => (i - 1 + visibleOptions.length) % visibleOptions.length);
    } else if (e.key === 'Enter' && !e.nativeEvent?.isComposing) {
      e.preventDefault();
      if (visibleOptions[activeIdx]) selectOption(visibleOptions[activeIdx]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
    }
  };

  const onTriggerKeyDown = e => {
    if (disabled) return;
    if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      toggle();
      return;
    }
    if (!open) return;
    onMenuKeyDown(e);
  };

  return h('div', {
    ref: rootRef,
    className: `st-select-wrap st-select-${variant} ${open ? 'open' : ''} ${className}`,
    'data-studio-select': ariaLabel || '1',
  },
  h('button', {
    type: 'button',
    className: 'st-select-trigger',
    disabled,
    'aria-label': ariaLabel,
    'aria-haspopup': 'listbox',
    'aria-expanded': open,
    title: title || selected?.label || placeholder,
    onClick: toggle,
    onKeyDown: onTriggerKeyDown,
  },
  h('span', { className: 'st-select-label' },
    selected?.dotColor ? h('span', { className: 'st-select-dot', style: { background: selected.dotColor } }) : null,
    selected?.label || placeholder),
  h(ChevronDownIcon, { open })),
  open ? h('div', {
    className: `st-select-menu st-select-menu-${placement}`,
    role: 'listbox',
    'aria-label': ariaLabel,
  },
  searchable ? h('div', { className: 'st-select-search-wrap', onClick: e => e.stopPropagation() },
    h('input', {
      ref: searchInputRef,
      type: 'search',
      className: 'st-select-search',
      'aria-label': `${ariaLabel || '选项'}搜索`,
      placeholder: searchPlaceholder,
      value: searchQuery,
      onChange: e => setSearchQuery(e.target.value),
      onKeyDown: onMenuKeyDown,
    })) : null,
  visibleOptions.length
    ? h('div', { className: 'st-select-list' },
        visibleOptions.map((opt, idx) => {
          const isSelected = opt.value === value;
          return h('button', {
            key: String(opt.value),
            type: 'button',
            role: 'option',
            disabled: opt.disabled,
            'aria-selected': isSelected,
            className: `st-select-opt ${isSelected ? 'selected' : ''} ${idx === activeIdx ? 'active' : ''}`,
            onMouseEnter: () => setActiveIdx(idx),
            onClick: () => selectOption(opt),
          },
          h('div', { className: 'st-select-opt-body' },
            h('span', { className: 'st-select-opt-label' },
              opt.dotColor ? h('span', { className: 'st-select-dot', style: { background: opt.dotColor } }) : null,
              opt.label),
            opt.sub ? h('span', { className: 'st-select-opt-sub' }, opt.sub) : null),
          isSelected ? h(CheckIcon) : opt.badge ? h('span', { className: 'st-select-opt-badge' }, opt.badge) : null);
        }))
    : h('div', { className: 'st-select-empty' }, searchQuery.trim() ? '无匹配项' : '暂无可选项'),
  footerAction ? h('div', { className: 'st-select-footer' },
    h('button', {
      type: 'button',
      className: 'st-select-footer-btn',
      onClick: () => { setOpen(false); footerAction.onClick?.(); },
    }, footerAction.label)) : null) : null);
}
