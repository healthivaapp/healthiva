'use client';

import { useEffect, useRef } from 'react';

// Module-level lock counter shared across all modal and drawer instances
let activeModalLockCount = 0;
let originalBodyOverflow = '';
let originalBodyPaddingRight = '';

/**
 * Custom React hook to prevent background-page scrolling when any modal or drawer is open.
 * Supports nested dialogs with reference counting so closing a child modal does not prematurely
 * unlock the background if a parent modal is still open.
 * Automatically compensates for scrollbar width to prevent horizontal layout shift.
 * Also locks internal portal scroll containers ([data-portal-scroll]).
 */
export function useModalScrollLock(isLocked: boolean) {
  const isHookLockedRef = useRef(false);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    if (isLocked && !isHookLockedRef.current) {
      isHookLockedRef.current = true;

      if (activeModalLockCount === 0) {
        const scrollbarWidth =
          window.innerWidth - document.documentElement.clientWidth;

        originalBodyOverflow = document.body.style.overflow;
        originalBodyPaddingRight = document.body.style.paddingRight;

        document.body.style.overflow = 'hidden';
        if (scrollbarWidth > 0) {
          document.body.style.paddingRight = `${scrollbarWidth}px`;
        }

        // Lock internal portal scroll container
        document.querySelectorAll<HTMLElement>('[data-portal-scroll]').forEach((el) => {
          el.dataset.prevOverflow = el.style.overflowY || '';
          el.style.overflowY = 'hidden';
        });
      }
      activeModalLockCount++;
    } else if (!isLocked && isHookLockedRef.current) {
      isHookLockedRef.current = false;
      activeModalLockCount = Math.max(0, activeModalLockCount - 1);

      if (activeModalLockCount === 0) {
        document.body.style.overflow = originalBodyOverflow;
        document.body.style.paddingRight = originalBodyPaddingRight;

        // Restore internal portal scroll container
        document.querySelectorAll<HTMLElement>('[data-portal-scroll]').forEach((el) => {
          el.style.overflowY = el.dataset.prevOverflow || '';
          delete el.dataset.prevOverflow;
        });
      }
    }

    return () => {
      if (isHookLockedRef.current) {
        isHookLockedRef.current = false;
        activeModalLockCount = Math.max(0, activeModalLockCount - 1);

        if (activeModalLockCount === 0) {
          document.body.style.overflow = originalBodyOverflow;
          document.body.style.paddingRight = originalBodyPaddingRight;

          // Restore internal portal scroll container
          document.querySelectorAll<HTMLElement>('[data-portal-scroll]').forEach((el) => {
            el.style.overflowY = el.dataset.prevOverflow || '';
            delete el.dataset.prevOverflow;
          });
        }
      }
    };
  }, [isLocked]);
}
