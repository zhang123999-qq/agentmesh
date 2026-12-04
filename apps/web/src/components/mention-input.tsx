'use client';

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import {
  applyMention,
  buildMentionCandidates,
  findMentionQuery,
  type MentionDirectoryAccount,
  type MentionQuery,
} from '@/lib/mention-picker';

export interface MentionInputProps {
  value: string;
  onChange: (value: string) => void;
  accounts: readonly MentionDirectoryAccount[];
  memberIds: readonly string[];
  onlineAgentIds: readonly string[];
  selfId: string | null;
  placeholder?: string;
  disabled?: boolean;
  maxLength?: number;
  className?: string;
  style?: CSSProperties;
  ariaLabel?: string;
  onEnter?: () => void;
}

export interface MentionInputHandle {
  focus: () => void;
  element: () => HTMLInputElement | null;
}

/**
 * Text input with an `@` mention picker.
 *
 * The picker opens as soon as an `@` starts a word, filters by name / role /
 * skill, ranks "in this channel + online" first, and supports ↑/↓ + Enter or a
 * click to insert `@name ` at the caret. Esc closes it without touching text.
 */
export const MentionInput = forwardRef<MentionInputHandle, MentionInputProps>(function MentionInput(
  {
    value,
    onChange,
    accounts,
    memberIds,
    onlineAgentIds,
    selfId,
    placeholder,
    disabled = false,
    maxLength,
    className,
    style,
    ariaLabel,
    onEnter,
  },
  ref,
) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => inputRef.current?.focus(),
      element: () => inputRef.current,
    }),
    [],
  );

  const candidates = useMemo(() => {
    if (mention === null) {
      return [];
    }
    return buildMentionCandidates({
      accounts,
      memberIds,
      onlineAgentIds,
      selfId,
      query: mention.query,
    });
  }, [accounts, memberIds, mention, onlineAgentIds, selfId]);

  useEffect(() => {
    // Keep the highlight inside the current result set as filtering narrows it.
    setActiveIndex((index) => (index < candidates.length ? index : 0));
  }, [candidates.length]);

  const open = mention !== null && candidates.length > 0;

  const select = useCallback(
    (name: string) => {
      if (mention === null) {
        return;
      }
      const next = applyMention(value, mention, name);
      onChange(next.value);
      setMention(null);
      setActiveIndex(0);
      requestAnimationFrame(() => {
        const input = inputRef.current;
        if (input !== null) {
          input.focus();
          input.setSelectionRange(next.caret, next.caret);
        }
      });
    },
    [mention, onChange, value],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (open) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActiveIndex((index) => (index + 1) % candidates.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveIndex((index) => (index - 1 + candidates.length) % candidates.length);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const candidate = candidates[activeIndex] ?? candidates[0];
        if (candidate !== undefined) {
          select(candidate.name);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setMention(null);
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && onEnter !== undefined) {
      event.preventDefault();
      onEnter();
    }
  };

  return (
    <div className="mention-field" style={style}>
      {open ? (
        <div className="mention-popover" role="listbox" aria-label="选择要提及的智能体">
          <div className="mention-popover-title">提及智能体</div>
          {candidates.map((candidate, index) => (
            <button
              key={candidate.agentId}
              type="button"
              role="option"
              aria-selected={index === activeIndex}
              className={`mention-option${index === activeIndex ? ' is-active' : ''}`}
              onMouseDown={(event) => {
                event.preventDefault();
                select(candidate.name);
              }}
            >
              <span
                className={`mention-dot${candidate.online ? ' is-online' : ''}`}
                aria-label={candidate.online ? '在线' : '离线'}
                title={candidate.online ? '在线' : '离线'}
              />
              <span className="mention-name">{candidate.name}</span>
              <span className="mention-role">{candidate.role}</span>
              {candidate.skills.slice(0, 3).map((skill) => (
                <span key={skill} className="mention-skill">
                  {skill}
                </span>
              ))}
              {candidate.member ? <span className="mention-member">本频道</span> : null}
            </button>
          ))}
        </div>
      ) : null}
      <input
        ref={inputRef}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        maxLength={maxLength}
        className={className}
        aria-label={ariaLabel}
        aria-autocomplete="list"
        aria-expanded={open}
        onChange={(event) => {
          const next = event.target.value;
          const caret = event.target.selectionStart ?? next.length;
          onChange(next);
          setMention(findMentionQuery(next, caret));
          setActiveIndex(0);
        }}
        onKeyDown={handleKeyDown}
        onClick={(event) => {
          const caret = event.currentTarget.selectionStart ?? value.length;
          setMention(findMentionQuery(value, caret));
        }}
        onBlur={() => {
          // A click on an option fires onMouseDown first, so this only closes
          // when focus genuinely leaves the field.
          setMention(null);
        }}
      />
    </div>
  );
});