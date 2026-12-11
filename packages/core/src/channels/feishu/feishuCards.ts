import type { ApprovalDecision } from '@nexus/protocol';
import type { PendingApproval } from '../../approval/ApprovalService.js';

/**
 * 飞书交互式卡片构造。
 *
 * 安全要点：命令 / 路径预览里的内容可能自带反引号，
 * 必须按内容中**最长反引号串**动态加长代码围栏，
 * 防止命令文本提前闭合代码块造成「提示逃逸」。
 */

/** 根据内容动态生成足够长的代码围栏。 */
export function codeFence(content: string): string {
  // 找出所有连续反引号串，取最长的一个
  let longest = 0;
  const re = /`+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    longest = Math.max(longest, match[0].length);
  }
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${content}\n${fence}`;
}

/** 超长预览安全截断。 */
export function truncatePreview(content: string, limit = 800): string {
  if (content.length <= limit) return content;
  return `${content.slice(0, limit)}…（已截断，共 ${content.length} 字）`;
}

export interface ApprovalCardParams {
  sessionTitle: string;
  approvalId: string;
  /**
   * 触发审批的会话 id。
   *
   * 必须写进按钮 value：飞书长连接的卡片回调**不会**回传会话上下文，
   * 适配器只能靠按钮里携带的 sessionId 找回会话（P0-2）。
   */
  sessionId: string;
  toolName: string;
  reason: string;
  /** 目标命令 / 路径预览。 */
  target: string;
  /** 超时时长说明。 */
  timeoutNote?: string;
}

/** 构造「待审批」交互卡片。 */
export function buildApprovalCard(params: ApprovalCardParams): Record<string, unknown> {
  const timeoutNote = params.timeoutNote ?? '5 分钟内无人响应将自动拒绝（fail-closed）';
  const shortId = params.approvalId.slice(0, 8);
  return {
    config: { wide_screen_mode: true },
    header: {
      template: 'orange',
      title: { tag: 'plain_text', content: '⚠️ 高危操作待审批' },
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: [
            `**会话**：${params.sessionTitle}`,
            `**工具**：${params.toolName}`,
            `**拦截原因**：${params.reason}`,
            '',
            '**待执行内容**：',
            codeFence(truncatePreview(params.target)),
            '',
            `**超时说明**：${timeoutNote}`,
          ].join('\n'),
        },
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '✅ 仅本次允许' },
            type: 'primary',
            value: {
              nexusAction: 'approval',
              sessionId: params.sessionId,
              approvalId: params.approvalId,
              decision: 'allowed-once',
            },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '❌ 拒绝' },
            type: 'danger',
            value: {
              nexusAction: 'approval',
              sessionId: params.sessionId,
              approvalId: params.approvalId,
              decision: 'rejected',
            },
          },
        ],
      },
      {
        tag: 'note',
        elements: [
          {
            tag: 'plain_text',
            content: `也可直接回复：/approve ${shortId} 或 /reject ${shortId}`,
          },
        ],
      },
    ],
  };
}

/** 构造「已裁决」只读卡片（替换按钮，杜绝手机端残留过期按钮）。 */
export function buildResolvedCard(params: {
  decision: ApprovalDecision;
  source?: string;
}): Record<string, unknown> {
  const sourceLabel = params.source ? `（来源：${params.source}）` : '';
  let title: string;
  let template: string;
  let body: string;
  if (params.decision === 'allowed-once') {
    title = '✅ 已批准';
    template = 'green';
    body = `本次操作已放行${sourceLabel}。`;
  } else if (params.decision === 'rejected') {
    title = '❌ 已拒绝';
    template = 'red';
    body = `本次操作已被拒绝${sourceLabel}。`;
  } else if (params.decision === 'unavailable') {
    title = '⌛ 审批超时未响应，已自动拒绝';
    template = 'grey';
    body = '审批超时未响应，系统已按 fail-closed 策略自动拒绝。';
  } else {
    title = '🚫 审批已取消';
    template = 'grey';
    body = `本次审批已取消${sourceLabel}。`;
  }
  return {
    config: { wide_screen_mode: true },
    header: { template, title: { tag: 'plain_text', content: title } },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: body } },
    ],
  };
}

/** 构造普通文本消息卡片（用于主动推送摘要）。 */
export function buildTextCard(title: string, body: string): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: title },
    },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: body } }],
  };
}

/** 从 PendingApproval 提取卡片所需的预览文本。 */
export function previewTargetOf(pending: PendingApproval): string {
  if (pending.target) return pending.target;
  const params = pending.params ?? {};
  if (typeof params['cmd'] === 'string') return params['cmd'];
  if (typeof params['path'] === 'string') return params['path'];
  return pending.detail || pending.title;
}
