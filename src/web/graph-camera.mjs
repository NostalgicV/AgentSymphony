import * as React from 'react';

const clampScale = (scale, minScale = 0.08, maxScale = 2) => Math.min(maxScale, Math.max(minScale, scale));

function readStoredCamera(key) {
  if (!key || typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (['x', 'y', 'scale'].every(k => Number.isFinite(parsed?.[k]))) return parsed;
  } catch { /* ignore */ }
  return null;
}

export function useGraphCamera({
  width,
  height,
  bounds,
  layoutKey,
  initialCamera,
  onChange,
  storageKey = '',
  wheelMode = 'pan',
  minScale = 0.08,
  maxScale = 2,
  padding = 36,
  autoFitOnGeometry = true,
}) {
  const wrap = React.useRef(null);
  const drag = React.useRef(null);
  const animRef = React.useRef(null);
  const spaceHeld = React.useRef(false);
  const dimensions = React.useRef();
  const wheelModeRef = React.useRef(wheelMode);
  wheelModeRef.current = wheelMode;
  dimensions.current = bounds || { x: 0, y: 0, width, height };

  const resolveInitial = () => {
    const stored = readStoredCamera(storageKey);
    if (stored) return stored;
    if (initialCamera && ['x', 'y', 'scale'].every(key => Number.isFinite(initialCamera[key]))) {
      return initialCamera;
    }
    return { x: 24, y: 24, scale: 1 };
  };

  const hasSavedRef = React.useRef(Boolean(readStoredCamera(storageKey) || (initialCamera && ['x', 'y', 'scale'].every(key => Number.isFinite(initialCamera[key])))));
  const [camera, setCamera] = React.useState(resolveInitial);
  const cameraRef = React.useRef(camera);
  cameraRef.current = camera;

  const cancelAnim = React.useCallback(() => {
    if (animRef.current !== null) {
      cancelAnimationFrame(animRef.current);
      animRef.current = null;
    }
  }, []);

  const animateTo = React.useCallback((target, durationMs = 200) => {
    cancelAnim();
    if (!durationMs || typeof requestAnimationFrame !== 'function') {
      setCamera(target);
      return;
    }
    const start = cameraRef.current;
    const t0 = performance.now();
    const tick = now => {
      const p = Math.min(1, (now - t0) / durationMs);
      const ease = 1 - Math.pow(1 - p, 3);
      setCamera({
        x: start.x + (target.x - start.x) * ease,
        y: start.y + (target.y - start.y) * ease,
        scale: start.scale + (target.scale - start.scale) * ease,
      });
      if (p < 1) {
        animRef.current = requestAnimationFrame(tick);
      } else {
        animRef.current = null;
      }
    };
    animRef.current = requestAnimationFrame(tick);
  }, [cancelAnim]);

  const computeFitCamera = React.useCallback(() => {
    if (!wrap.current) return null;
    const rect = wrap.current.getBoundingClientRect();
    const box = dimensions.current;
    if (!rect.width || !rect.height || !box?.width || !box?.height) return null;
    const usableW = Math.max(40, rect.width - padding * 2);
    const usableH = Math.max(40, rect.height - padding * 2);
    const scale = Math.min(1, clampScale(Math.min(usableW / box.width, usableH / box.height), minScale, maxScale));
    return {
      scale,
      x: (rect.width - box.width * scale) / 2 - box.x * scale,
      y: (rect.height - box.height * scale) / 2 - box.y * scale,
    };
  }, [minScale, maxScale, padding]);

  const fit = React.useCallback((animated = false) => {
    const next = computeFitCamera();
    if (!next) return;
    if (animated) animateTo(next, 220);
    else { cancelAnim(); setCamera(next); }
  }, [computeFitCamera, animateTo, cancelAnim]);

  const centerOn = React.useCallback((worldX, worldY, targetScale = null, animated = true) => {
    if (!wrap.current) return;
    const rect = wrap.current.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const scale = clampScale(targetScale ?? cameraRef.current.scale, minScale, maxScale);
    const next = {
      scale,
      x: rect.width / 2 - worldX * scale,
      y: rect.height / 2 - worldY * scale,
    };
    if (animated) animateTo(next, 240);
    else { cancelAnim(); setCamera(next); }
  }, [minScale, maxScale, animateTo, cancelAnim]);

  const zoom = React.useCallback((factor, x, y, animated = false) => {
    if (!wrap.current) return;
    const rect = wrap.current.getBoundingClientRect();
    x ??= rect.width / 2;
    y ??= rect.height / 2;
    const old = cameraRef.current;
    const scale = clampScale(old.scale * factor, minScale, maxScale);
    const ratio = scale / old.scale;
    const next = { scale, x: x - (x - old.x) * ratio, y: y - (y - old.y) * ratio };
    if (animated) animateTo(next, 140);
    else { cancelAnim(); setCamera(next); }
  }, [minScale, maxScale, animateTo, cancelAnim]);

  const resetZoom = React.useCallback((animated = true) => {
    if (!wrap.current) return;
    const rect = wrap.current.getBoundingClientRect();
    const old = cameraRef.current;
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const worldX = (cx - old.x) / old.scale;
    const worldY = (cy - old.y) / old.scale;
    centerOn(worldX, worldY, 1, animated);
  }, [centerOn]);

  const setCameraDirect = React.useCallback(next => {
    cancelAnim();
    setCamera(old => {
      const resolved = typeof next === 'function' ? next(old) : next;
      return {
        x: Number.isFinite(resolved.x) ? resolved.x : old.x,
        y: Number.isFinite(resolved.y) ? resolved.y : old.y,
        scale: clampScale(Number.isFinite(resolved.scale) ? resolved.scale : old.scale, minScale, maxScale),
      };
    });
  }, [cancelAnim, minScale, maxScale]);

  // Fit on layoutKey switch (unless a saved camera exists for the new storageKey)
  const prevLayoutKey = React.useRef(layoutKey);
  const prevStorageKey = React.useRef(storageKey);
  const firstMount = React.useRef(true);
  const geometryKey = JSON.stringify(dimensions.current);

  React.useEffect(() => {
    if (firstMount.current) {
      firstMount.current = false;
      if (!hasSavedRef.current) fit(false);
      return;
    }
    if (storageKey !== prevStorageKey.current) {
      prevStorageKey.current = storageKey;
      prevLayoutKey.current = layoutKey;
      const saved = readStoredCamera(storageKey);
      if (saved) { cancelAnim(); setCamera(saved); }
      else fit(false);
      return;
    }
    if (layoutKey !== prevLayoutKey.current) {
      prevLayoutKey.current = layoutKey;
      fit(false);
      return;
    }
    if (autoFitOnGeometry) {
      fit(false);
    }
  }, [layoutKey, storageKey, geometryKey, autoFitOnGeometry, fit, cancelAnim]);

  React.useEffect(() => {
    const element = wrap.current;
    if (!element) return;
    let size = element.getBoundingClientRect();
    const observer = new ResizeObserver(() => {
      const next = element.getBoundingClientRect();
      if (autoFitOnGeometry && size.width !== next.width) fit(false);
      size = next;
    });
    observer.observe(element);
    if (autoFitOnGeometry) window.addEventListener('resize', fit);
    return () => {
      observer.disconnect();
      if (autoFitOnGeometry) window.removeEventListener('resize', fit);
      cancelAnim();
    };
  }, [fit, autoFitOnGeometry, cancelAnim]);

  // Notify listener & debounce persist per storageKey
  React.useEffect(() => {
    onChange?.(camera);
    if (!storageKey || typeof localStorage === 'undefined') return;
    const timer = setTimeout(() => {
      try {
        localStorage.setItem(storageKey, JSON.stringify({
          x: Math.round(camera.x * 10) / 10,
          y: Math.round(camera.y * 10) / 10,
          scale: Math.round(camera.scale * 1000) / 1000,
        }));
      } catch { /* ignore */ }
    }, 180);
    return () => clearTimeout(timer);
  }, [camera, onChange, storageKey]);

  // Wheel pan / zoom
  React.useEffect(() => {
    const element = wrap.current;
    if (!element) return;
    const wheel = event => {
      if (event.target.closest?.('[data-graph-scroll-native]')) return;
      event.preventDefault();
      cancelAnim();
      const shouldZoom = wheelModeRef.current === 'zoom'
        ? !event.shiftKey
        : (event.ctrlKey || event.metaKey);
      if (shouldZoom) {
        const rect = element.getBoundingClientRect();
        const factor = event.deltaY > 0 ? 1 / 1.12 : 1.12;
        zoom(factor, event.clientX - rect.left, event.clientY - rect.top, false);
      } else {
        const dx = event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX;
        const dy = event.shiftKey && !event.deltaX ? 0 : event.deltaY;
        setCamera(old => ({ ...old, x: old.x - dx, y: old.y - dy }));
      }
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [zoom, cancelAnim]);

  // Track Space key for Figma-style space+drag panning
  React.useEffect(() => {
    const onDown = e => {
      if (e.code === 'Space' && !/INPUT|TEXTAREA|SELECT/.test(e.target?.tagName || '')) {
        spaceHeld.current = true;
      }
    };
    const onUp = e => {
      if (e.code === 'Space') spaceHeld.current = false;
    };
    const onBlur = () => { spaceHeld.current = false; };
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  const finish = event => {
    if (drag.current?.pointerId === event.pointerId) drag.current = null;
  };
  const handlers = {
    onPointerDown: event => {
      const isMiddle = event.button === 1;
      const isLeft = event.button === 0;
      if (!isMiddle && !isLeft) return;
      if (event.target.closest?.('button,input,select,textarea,a,[data-graph-ui]')) return;
      if (!isMiddle && !spaceHeld.current && event.target.closest?.('[data-graph-card]')) return;
      cancelAnim();
      wrap.current?.focus();
      drag.current = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        ox: cameraRef.current.x,
        oy: cameraRef.current.y,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerMove: event => {
      const active = drag.current;
      if (!active || active.pointerId !== event.pointerId) return;
      const x = active.ox + event.clientX - active.x;
      const y = active.oy + event.clientY - active.y;
      setCamera(old => ({ ...old, x, y }));
    },
    onPointerUp: finish,
    onPointerCancel: finish,
    onLostPointerCapture: finish,
    onKeyDown: event => {
      if (event.target !== event.currentTarget) return;
      if (['+', '=', '-', '0', 'Home'].includes(event.key)) {
        event.preventDefault();
        if (event.key === 'Home') fit(true);
        else if (event.key === '0') resetZoom(true);
        else zoom(event.key === '-' ? 1 / 1.2 : 1.2, undefined, undefined, true);
      } else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
        event.preventDefault();
        const dx = event.key === 'ArrowLeft' ? 60 : event.key === 'ArrowRight' ? -60 : 0;
        const dy = event.key === 'ArrowUp' ? 60 : event.key === 'ArrowDown' ? -60 : 0;
        setCamera(old => ({ ...old, x: old.x + dx, y: old.y + dy }));
      }
    },
  };

  return { wrap, camera, fit, zoom, resetZoom, centerOn, setCameraDirect, handlers };
}
