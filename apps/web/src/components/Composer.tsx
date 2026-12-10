import { useEffect, useMemo, useRef, useState } from 'react';
import { CornerDownLeft, Square, Sparkles, Terminal } from 'lucide-react';
import { useAppStore } from '../store/appStore';
import { cn } from '../lib/utils';

const SLASH_COMMANDS: Array<{ name: string; description: string }> = [
  { name: '/new', description: '新建会话（可继续使用当前绑定目录）' },
  { name: '/model', description: '查看或切换当前模型（/model <providerId>/<modelId>）' },
  { name: '/permissions', description: '查看或切换权限预设（read-only|workspace-write|danger-full-access）' },
  { name: '/stop', description: '中止当前活跃轮次' },
  { name: '/compact', description: '把历史对话压缩为结构化摘要' },
  { name: '/plan', description: '进入/退出规划模式' },
  { name: '/skills', description: '列出可用技能' },
  { name: '/goal', description: '目标驱动：/goal <目标|pause|resume|clear>' },
];

interface MenuItem {
  key: string;
  label: string;
  description: string;
  kind: 'command' | 'skill';
}

export function Composer() {
  const view = useAppStore((s) => s.view);
  const skills = useAppStore((s) => s.skills);
  const submit = useAppStore((s) => s.submit);
  const stop = useAppStore((s) => s.stop);

  const [value, setValue] = useState('');
  const [menuIndex, setMenuIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  const running = view?.status === 'running';

  const slashQuery = useMemo(() => {
    if (!value.startsWith('/')) return null;
    const rest = value.slice(1);
    if (rest.includes(' ') || rest.includes('\n')) return null;
    return rest.toLowerCase();
  }, [value]);

  const items = useMemo<MenuItem[]>(() => {
    if (slashQuery === null) return [];
    const commands = SLASH_COMMANDS.filter(
      (item) => item.name.slice(1).toLowerCase().startsWith(slashQuery),
    ).map<MenuItem>((item) => ({
      key: item.name,
      label: item.name,
      description: item.description,
      kind: 'command',
    }));

    const skillItems = skills
      .filter((skill) => skill.name.toLowerCase().startsWith(slashQuery))
      .map<MenuItem>((skill) => ({
        key: `/skill ${skill.name}`,
        label: `/skill ${skill.name}`,
        description: skill.description || '技能',
        kind: 'skill',
      }));

    return [...commands, ...skillItems];
  }, [slashQuery, skills]);

  useEffect(() => {
    setMenuOpen(items.length > 0);
    setMenuIndex(0);
  }, [items.length, slashQuery]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [value]);

  const send = () => {
    const content = value.trim();
    if (!content || running) return;
    setValue('');
    void submit(content);
  };

  const applyItem = (item: MenuItem) => {
    setValue(`${item.key} `);
    setMenuOpen(false);
    textareaRef.current?.focus();
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (menuOpen && items.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setMenuIndex((prev) => (prev + 1) % items.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setMenuIndex((prev) => (prev - 1 + items.length) % items.length);
        return;
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && items[menuIndex])) {
        event.preventDefault();
        const picked = items[menuIndex];
        if (picked) applyItem(picked);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenuOpen(false);
        return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send();
    }
  };

  const disabled = !view;

  return (
    <div className="relative border-t px-4 py-3" style={{ borderColor: 'var(--app-border)' }}>
      {menuOpen && items.length > 0 ? (
        <div
          className="panel scroll-thin absolute bottom-full left-4 right-4 z-10 mb-2 max-h-64 overflow-y-auto p-1 shadow-xl"
          style={{ maxWidth: 'calc(100% - 2rem)' }}
        >
          {items.map((item, index) => (
            <button
              key={item.key}
              type="button"
              className={cn(
                'flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left text-[12px]',
                index === menuIndex ? 'bg-[var(--app-accent-soft)]' : 'hover:bg-[var(--app-panel-2)]',
              )}
              onMouseEnter={() => setMenuIndex(index)}
              onClick={() => applyItem(item)}
            >
              {item.kind === 'command' ? (
                <Terminal size={12} className="mt-0.5 shrink-0 muted" />
              ) : (
                <Sparkles size={12} className="mt-0.5 shrink-0 muted" />
              )}
              <span className="min-w-0">
                <span className="font-mono font-medium">{item.label}</span>
                <span className="block truncate muted">{item.description}</span>
              </span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="flex items-end gap-2">
        <textarea
          ref={textareaRef}
          className="textarea min-h-[44px] flex-1 resize-none"
          rows={1}
          placeholder={
            disabled
              ? '请先在左侧选择或新建一个会话…'
              : running
                ? '正在运行中，可输入补充说明后发送…'
                : '输入消息，输入 / 可唤起命令与技能补全（Enter 发送，Shift+Enter 换行）'
          }
          value={value}
          disabled={disabled}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={onKeyDown}
        />

        {running ? (
          <button
            type="button"
            className="btn btn-danger shrink-0"
            style={{ background: 'var(--app-danger)', color: '#fff' }}
            onClick={() => void stop()}
          >
            <Square size={13} />
            停止
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary shrink-0"
            disabled={disabled || !value.trim()}
            onClick={send}
          >
            <CornerDownLeft size={13} />
            发送
          </button>
        )}
      </div>
    </div>
  );
}
