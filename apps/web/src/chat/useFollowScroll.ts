import { useCallback, useLayoutEffect, useRef, useState } from 'react';

/** Within this many px of the bottom, the reader is looking at the latest output. */
export const NEAR_BOTTOM_PX = 80;

/** The slice of a scroll container the follow logic reads and writes. */
export type ScrollBox = { scrollTop: number; readonly scrollHeight: number; readonly clientHeight: number };

/**
 * Decides whether the chat keeps the newest output in view — ported from
 * streaming-agent-console (app/src/transcript/useTranscriptScroll.ts),
 * without its paged-history anchoring, which this chat doesn't need.
 *
 * Only the reader turns following off, and only by scrolling up: content
 * growth never lowers `scrollTop`, so a scroll event that finds the bottom
 * further away than the threshold — because tokens arrived after our last
 * pin — is not mistaken for the reader leaving. Coming back near the bottom,
 * or Jump to latest, turns it on again.
 */
export class FollowScroll {
  following = true;
  private lastTop = 0;
  private readonly onChange: (following: boolean) => void;

  constructor(onChange: (following: boolean) => void) {
    this.onChange = onChange;
  }

  /** A scroll event, whoever caused it. */
  scrolled(box: ScrollBox): void {
    const top = box.scrollTop;
    const distance = box.scrollHeight - top - box.clientHeight;
    // Content shrinking at the bottom clamps `scrollTop` down too, but leaves the box at the bottom.
    const readerScrolledUp = top < this.lastTop - 1 && distance > 1;
    this.lastTop = top;
    if (readerScrolledUp) {
      this.set(false);
    } else if (distance <= NEAR_BOTTOM_PX) {
      this.set(true);
    }
  }

  /** Content or the box changed size: keep the bottom in view if the reader is following. */
  settle(box: ScrollBox): void {
    if (this.following) {
      this.pin(box);
    }
  }

  /** Jump to latest. */
  jump(box: ScrollBox): void {
    this.set(true);
    this.pin(box);
  }

  private pin(box: ScrollBox): void {
    box.scrollTop = box.scrollHeight - box.clientHeight;
    this.lastTop = box.scrollTop;
  }

  private set(following: boolean): void {
    if (following !== this.following) {
      this.following = following;
      this.onChange(following);
    }
  }
}

/**
 * Follow-scroll for the chat. `boxRef` goes on the scrolling element,
 * `contentRef` on the element that grows inside it.
 *
 * Every render of the owner re-pins while following, so streamed tokens stay
 * in view before paint. A `ResizeObserver` covers layout that changes without
 * such a render (Markdown reflow, a resized dialog): a resized box always,
 * content only while a turn is `live`.
 */
export function useFollowScroll(live: boolean) {
  const boxRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const [follow] = useState(() => new FollowScroll(setFollowing));
  const liveRef = useRef(live);

  useLayoutEffect(() => {
    liveRef.current = live;
  }, [live]);

  useLayoutEffect(() => {
    const box = boxRef.current;
    const content = contentRef.current;
    if (!box || !content) {
      return;
    }
    const onScroll = () => follow.scrolled(box);
    box.addEventListener('scroll', onScroll, { passive: true });
    const observer = new ResizeObserver((entries) => {
      if (liveRef.current || entries.some((entry) => entry.target === box)) {
        follow.settle(box);
      }
    });
    observer.observe(box);
    observer.observe(content);
    return () => {
      box.removeEventListener('scroll', onScroll);
      observer.disconnect();
    };
  }, [follow]);

  useLayoutEffect(() => {
    if (boxRef.current) {
      follow.settle(boxRef.current);
    }
  });

  const jumpToLatest = useCallback(() => {
    if (boxRef.current) {
      follow.jump(boxRef.current);
    }
  }, [follow]);

  return { boxRef, contentRef, following, jumpToLatest };
}
