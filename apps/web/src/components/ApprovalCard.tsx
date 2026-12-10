import { ShieldAlert } from 'lucide-react';
import { useAppStore } from '../store/appStore';
import { stringifyValue } from '../lib/utils';
import { Button } from './ui';

export function ApprovalCard() {
  const view = useAppStore((s) => s.view);
  const respondApproval = useAppStore((s) => s.respondApproval);
  const approval = view?.pendingApproval;

  if (!approval) return null;

  const params = approval.params ?? {};

  return (
    <section
      className="panel mx-4 my-2 p-4"
      style={{ borderColor: 'var(--app-danger)', background: 'var(--app-danger-soft)' }}
    >
      <div className="flex items-center gap-2" style={{ color: 'var(--app-danger)' }}>
        <ShieldAlert size={16} />
        <h3 className="text-sm font-semibold">危险操作待审批 · {approval.toolName}</h3>
      </div>

      <p className="mt-2 text-sm font-medium">{approval.title}</p>
      {approval.detail ? <p className="mt-1 text-xs leading-relaxed">{approval.detail}</p> : null}

      <dl className="mt-3 space-y-1.5 text-xs">
        <div className="flex gap-2">
          <dt className="w-20 shrink-0 muted">原因</dt>
          <dd className="flex-1">{approval.reason}</dd>
        </div>
        {approval.target ? (
          <div className="flex gap-2">
            <dt className="w-20 shrink-0 muted">目标</dt>
            <dd className="flex-1 break-all font-mono">{approval.target}</dd>
          </div>
        ) : null}
        {Object.keys(params).length > 0 ? (
          <div className="flex gap-2">
            <dt className="w-20 shrink-0 muted">参数</dt>
            <dd className="flex-1">
              <pre
                className="scroll-thin overflow-x-auto rounded-md p-2 text-[11px] leading-relaxed"
                style={{ background: 'var(--app-panel)', border: '1px solid var(--app-border)' }}
              >
                {stringifyValue(params)}
              </pre>
            </dd>
          </div>
        ) : null}
      </dl>

      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="primary" onClick={() => void respondApproval('allowed-once')}>
          仅本次允许
        </Button>
        <Button variant="danger" onClick={() => void respondApproval('rejected')}>
          拒绝
        </Button>
      </div>
    </section>
  );
}
