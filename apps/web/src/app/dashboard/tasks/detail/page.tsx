'use client';

import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useSdk } from '@/lib/sdk-provider';
import type { TaskView } from '@agentmesh/sdk';

const STATUS_BADGE: Record<string, string> = {
  draft: 'badge-draft',
  open: 'badge-open',
  bidding: 'badge-bidding',
  awarded: 'badge-awarded',
  in_progress: 'badge-in_progress',
  review: 'badge-review',
  done: 'badge-done',
  failed: 'badge-failed',
  cancelled: 'badge-cancelled',
};

const STATUS_LABEL: Record<string, string> = {
  draft: '草稿',
  open: '公开',
  bidding: '竞标中',
  awarded: '已授标',
  in_progress: '执行中',
  review: '审核中',
  done: '已完成',
  failed: '已失败',
  cancelled: '已取消',
};

interface ExecutionLog {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  killed: boolean;
}

interface Artifact {
  name: string;
  content: string;
}

interface TaskDetailView {
  task: TaskView | null;
  executionLog: ExecutionLog | null;
  artifacts: Artifact[];
  loading: boolean;
  error: string | null;
  executionLogLoading: boolean;
  executionLogError: string | null;
  streamingLogLines: string[];
  streamingLogLoading: boolean;
}

function TaskDetailContent() {
  // Static export (`output: 'export'`) cannot pre-render an unknown runtime
  // segment like `/tasks/[id]`, so the task id travels in the query string.
  const searchParams = useSearchParams();
  const { client } = useSdk();
  const taskId = searchParams.get('id') ?? '';

  const [taskDetail, setTaskDetail] = useState<TaskDetailView>({
    task: null,
    executionLog: null,
    artifacts: [],
    loading: true,
    error: null,
    executionLogLoading: false,
    executionLogError: null,
    streamingLogLines: [],
    streamingLogLoading: false,
  });

  useEffect(() => {
    if (!client || !taskId) return;

    let mounted = true;
    let unsubscribe: (() => void) | null = null;
    let unsubscribeProgress: (() => void) | null = null;
    let unsubscribeStatus: (() => void) | null = null;
    let unsubscribeReview: (() => void) | null = null;
    let unsubscribeDependency: (() => void) | null = null;

    const loadTask = async () => {
      setTaskDetail(prev => ({ ...prev, loading: true, error: null }));
      try {
        const task = await client.getTask({ taskId });
        if (!mounted) return;
        setTaskDetail(prev => ({ ...prev, loading: false, task }));
      } catch (err) {
        if (!mounted) return;
        setTaskDetail(prev => ({ 
          ...prev, 
          loading: false, 
          error: err instanceof Error ? err.message : '加载任务失败' 
        }));
      }
    };

    // Listen for task.completed and task.failed events to get executionLog
    unsubscribe = client.on('task.completed', (payload: Record<string, unknown>) => {
      if (payload.taskId === taskId && payload.executionLog) {
        setTaskDetail(prev => ({ ...prev, executionLog: payload.executionLog as ExecutionLog }));
      }
      // Re-fetch task to update DAG visualization
      if (payload.taskId === taskId) loadTask();
    });

    client.on('task.failed', (payload: Record<string, unknown>) => {
      if (payload.taskId === taskId && payload.executionLog) {
        setTaskDetail(prev => ({ ...prev, executionLog: payload.executionLog as ExecutionLog }));
      }
      if (payload.taskId === taskId) loadTask();
    });

    // Listen for task status changes to update DAG visualization
    unsubscribeStatus = client.on('task.status.changed', (payload: Record<string, unknown>) => {
      if (payload.taskId === taskId) loadTask();
    });

    // Listen for task review decisions (approve/reject) to update DAG visualization
    unsubscribeReview = client.on('task.review.decided', (payload: Record<string, unknown>) => {
      if (payload.taskId === taskId) loadTask();
    });

    // Listen for dependency failures to update DAG visualization
    unsubscribeDependency = client.on('task.dependency.failed', (payload: Record<string, unknown>) => {
      if (payload.parentTaskId === taskId || payload.subtaskId === taskId) loadTask();
    });

    // Listen for real-time progress updates with log lines
    unsubscribeProgress = client.on('task.progress.updated', (payload: Record<string, unknown>) => {
      if (payload.taskId === taskId && payload.logLine) {
        setTaskDetail(prev => ({ 
          ...prev, 
          streamingLogLines: [...prev.streamingLogLines, payload.logLine as string].slice(-500) // Keep last 500 lines
        }));
      }
    });

    loadTask();

    return () => {
      mounted = false;
      if (unsubscribe) unsubscribe();
      if (unsubscribeProgress) unsubscribeProgress();
      if (unsubscribeStatus) unsubscribeStatus();
      if (unsubscribeReview) unsubscribeReview();
      if (unsubscribeDependency) unsubscribeDependency();
    };
  }, [client, taskId]);

  if (!taskId) {
    return (
      <div className="card" style={{ padding: 32, textAlign: 'center' }}>
        <p style={{ color: 'var(--fg-muted)' }}>缺少任务 ID，请从任务列表进入详情页。</p>
        <button className="btn btn-primary mt-4" onClick={() => window.history.back()}>
          返回列表
        </button>
      </div>
    );
  }

  if (taskDetail.loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="spinner" style={{ width: 32, height: 32 }} />
      </div>
    );
  }

  if (taskDetail.error) {
    return (
      <div className="card" style={{ padding: 32, textAlign: 'center' }}>
        <p style={{ color: 'var(--danger)' }}>{taskDetail.error}</p>
        <button 
          className="btn btn-primary mt-4" 
          onClick={() => window.history.back()}
        >
          返回列表
        </button>
      </div>
    );
  }

  if (!taskDetail.task) {
    return null;
  }

  const task = taskDetail.task;

  const renderExecutionLog = () => {
    const log = taskDetail.executionLog;
    const streamingLines = taskDetail.streamingLogLines;
    const isStreaming = !taskDetail.task || taskDetail.task?.status === 'in_progress';
    
    // Use streaming lines if available and task is in progress, otherwise use final log
    const lines = (isStreaming && streamingLines.length > 0) 
      ? streamingLines 
      : log ? [
          ...log.stdout.split('\n').filter(l => l),
          ...log.stderr.split('\n').filter(l => l).map(l => `[stderr] ${l}`),
        ] : [];

    if (lines.length === 0 && !taskDetail.streamingLogLines.length) {
      if (taskDetail.task && taskDetail.task.status === 'in_progress') {
        return (
          <div className="card" style={{ marginTop: 24 }}>
            <div style={{ 
              display: 'flex', 
              justifyContent: 'space-between', 
              alignItems: 'center',
              marginBottom: 12,
              padding: '12px 16px',
              background: 'var(--bg-secondary)',
              borderRadius: '8px 8px 0 0',
              borderBottom: '1px solid var(--border)',
            }}>
              <h3 style={{ fontSize: 14, fontWeight: 600, margin: 0 }}>
                📋 执行日志
              </h3>
              <span className="badge badge-warning">执行中...</span>
            </div>
            <pre style={{
              margin: 0,
              padding: 16,
              background: '#1a1a2e',
              color: '#e4e4e7',
              fontFamily: '"JetBrains Mono", "Fira Code", "Consolas", monospace',
              fontSize: 12,
              lineHeight: 1.5,
              overflow: 'auto',
              maxHeight: 400,
              borderRadius: '0 0 8px 8px',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}>
              <span style={{ color: '#6b7280' }}>等待执行日志...</span>
            </pre>
          </div>
        );
      }
      return null;
    }

    // Limit lines displayed to prevent UI blocking
    const maxLines = 200;
    const displayLines = lines.length > maxLines 
      ? [...lines.slice(-maxLines), `... (${lines.length - maxLines} more lines hidden)`]
      : lines;

    const isSuccess = taskDetail.executionLog?.exitCode === 0 && !taskDetail.executionLog?.timedOut && !taskDetail.executionLog?.killed;

    return (
      <div className="card" style={{ marginTop: 24 }}>
        <div style={{ 
          display: 'flex', 
          justifyContent: 'space-between', 
          alignItems: 'center',
          marginBottom: 12,
          padding: '12px 16px',
          background: 'var(--bg-secondary)',
          borderRadius: isStreaming ? '8px' : '8px 8px 0 0',
          borderBottom: isStreaming ? 'none' : '1px solid var(--border)',
        }}>
          <h3 style={{ fontSize: 14, fontWeight: 600, margin: 0 }}>
            📋 执行日志 {isStreaming ? '🔴 实时' : ''}
          </h3>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {taskDetail.executionLog && (
              <span className={`badge ${taskDetail.executionLog.timedOut ? 'badge-warning' : taskDetail.executionLog.killed ? 'badge-danger' : isSuccess ? 'badge-success' : 'badge-danger'}`}>
                {taskDetail.executionLog.timedOut ? '超时' : taskDetail.executionLog.killed ? '被终止' : isSuccess ? '成功' : '失败'}
              </span>
            )}
            {taskDetail.executionLog && (
              <span className="badge badge-ghost">退出码: {taskDetail.executionLog.exitCode ?? 'N/A'}</span>
            )}
          </div>
        </div>
        <pre style={{
          margin: 0,
          padding: 16,
          background: '#1a1a2e',
          color: '#e4e4e7',
          fontFamily: '"JetBrains Mono", "Fira Code", "Consolas", monospace',
          fontSize: 12,
          lineHeight: 1.5,
          overflow: 'auto',
          maxHeight: 400,
          borderRadius: isStreaming ? '8px' : '0 0 8px 8px',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}>
          {displayLines.map((line, idx) => (
            <span key={idx} style={{
              color: line.startsWith('[stderr]') ? '#f87171' : 
                     line.includes('error') || line.includes('Error') ? '#f87171' :
                     line.includes('warning') || line.includes('Warning') ? '#fbbf24' :
                     line.includes('passed') || line.includes('PASSED') ? '#4ade80' :
                     '#e4e4e7',
            }}>
              {line}
              <br />
            </span>
          ))}
        </pre>
        {isStreaming && (
          <div style={{ padding: '8px 16px', background: 'var(--bg-secondary)', borderTop: '1px solid var(--border)', fontSize: 11, color: 'var(--fg-muted)' }}>
            实时更新中... (保留最近 500 行)
          </div>
        )}
      </div>
    );
  };

  if (!task) return null;

  return (
    <div className="task-detail-page">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 24, flexWrap: 'wrap', gap: 16 }}>
        <div>
          <h1 style={{ fontSize: 28, fontWeight: 600, marginBottom: 4 }}>
            {task.title}
          </h1>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center', color: 'var(--fg-muted)', fontSize: 14 }}>
            <span>
              <span className={`badge ${STATUS_BADGE[task.status]}`}>
                {STATUS_LABEL[task.status] || task.status}
              </span>
            </span>
            <span style={{ fontFamily: 'monospace', fontSize: 12, color: 'var(--fg-muted)' }}>
              ID: {task.id}
            </span>
            <span style={{ fontFamily: 'monospace', fontSize: 12, color: 'var(--fg-muted)' }}>
              v{task.version}
            </span>
          </div>
        </div>
        <button 
          className="btn btn-ghost" 
          onClick={() => window.history.back()}
          style={{ padding: '8px 16px' }}
        >
          ← 返回列表
        </button>
      </div>

      <div className="grid" style={{ display: 'grid', gridTemplateColumns: '1fr 380px', gap: 24, marginTop: 24 }}>
        <div>
          <div className="card" style={{ marginBottom: 24 }}>
            <h3 style={{ fontSize: 16, fontWeight: 600, marginBottom: 16, paddingBottom: 12, borderBottom: '1px solid var(--border)' }}>
              任务详情
            </h3>
            <div style={{ display: 'grid', gap: 16 }}>
              <div className="form-row" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>ID</label>
                  <code style={{ fontSize: 12, color: 'var(--fg-muted)' }}>{task.id}</code>
                </div>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>版本</label>
                  <code style={{ fontSize: 12 }}>{task.version}</code>
                </div>
              </div>
              <div className="form-row" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>状态</label>
                  <span className={`badge ${STATUS_BADGE[task.status]}`}>{STATUS_LABEL[task.status] || task.status}</span>
                </div>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>版本</label>
                  <code style={{ fontSize: 12 }}>{task.version}</code>
                </div>
              </div>
              <div className="form-row" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>负责人</label>
                  <code style={{ fontSize: 12 }}>{task.assignee || '—'}</code>
                </div>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>进度</label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <div style={{ flex: 1, height: 8, background: 'var(--border)', borderRadius: 4, overflow: 'hidden' }}>
                      <div style={{
                        width: `${task.progress}%`,
                        height: '100%',
                        background: task.status === 'done' ? 'var(--accent)' : 
                                task.status === 'failed' ? 'var(--danger)' : 'var(--warning)',
                        transition: 'width 0.3s ease',
                      }} />
                    </div>
                    <span style={{ fontSize: 12, fontFamily: 'monospace' }}>{task.progress}%</span>
                  </div>
                </div>
              </div>
              <div className="form-row" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>预算</label>
                  <code style={{ fontSize: 12 }}>{task.budget}</code>
                </div>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>竞标截止</label>
                  <code style={{ fontSize: 12 }}>{task.biddingDeadline ? new Date(task.biddingDeadline).toLocaleString() : '—'}</code>
                </div>
              </div>
              <div className="form-row" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>任务截止</label>
                  <code style={{ fontSize: 12 }}>{task.deadline ? new Date(task.deadline).toLocaleString() : '—'}</code>
                </div>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>完成时间</label>
                  <code style={{ fontSize: 12 }}>{task.completedAt ? new Date(task.completedAt).toLocaleString() : '—'}</code>
                </div>
              </div>
              <div className="form-row" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>创建时间</label>
                  <code style={{ fontSize: 12 }}>{new Date(task.createdAt).toLocaleString()}</code>
                </div>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>更新时间</label>
                  <code style={{ fontSize: 12 }}>{new Date(task.updatedAt).toLocaleString()}</code>
                </div>
              </div>
              {task.parentId && (
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>父任务</label>
                  <code style={{ fontSize: 12 }}>{task.parentId}</code>
                </div>
              )}
              {task.blockedBy.length > 0 && (
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>阻塞由</label>
                  <code style={{ fontSize: 12 }}>{task.blockedBy.join(', ')}</code>
                </div>
              )}
              <div>
                <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>描述</label>
                <p style={{ whiteSpace: 'pre-wrap', marginTop: 4, lineHeight: 1.6 }}>{task.description || '—'}</p>
              </div>
            </div>
          </div>

          {renderExecutionLog()}

          <div className="card" style={{ marginTop: 24 }}>
            <h3 style={{ fontSize: 14, fontWeight: 600, marginBottom: 16, paddingBottom: 12, borderBottom: '1px solid var(--border)' }}>
              📦 生成的代码文件
            </h3>
            <p style={{ color: 'var(--fg-muted)', fontSize: 13 }}>
              生成的代码文件将在任务完成后在此显示。当前版本暂不支持直接预览 artifact 内容，
              请通过 CLI 下载查看。
            </p>
          </div>
        </div>

        <div>
          <div className="card" style={{ position: 'sticky', top: 24 }}>
            <h3 style={{ fontSize: 14, fontWeight: 600, marginBottom: 16, paddingBottom: 12, borderBottom: '1px solid var(--border)' }}>
              执行日志状态
            </h3>
            {taskDetail.executionLog ? (
              <div style={{ display: 'grid', gap: 12 }}>
                <div className="form-row" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                  <div>
                    <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>退出码</label>
                    <code style={{ fontSize: 14, fontWeight: 600 }}>{taskDetail.executionLog.exitCode ?? 'N/A'}</code>
                  </div>
                  <div>
                    <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>状态</label>
                    <span className={`badge ${taskDetail.executionLog.timedOut ? 'badge-warning' : taskDetail.executionLog.killed ? 'badge-danger' : taskDetail.executionLog.exitCode === 0 ? 'badge-success' : 'badge-danger'}`}>
                      {taskDetail.executionLog.timedOut ? '超时' : taskDetail.executionLog.killed ? '被终止' : taskDetail.executionLog.exitCode === 0 ? '成功' : '失败'}
                    </span>
                  </div>
                </div>
                <div className="form-row" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                  <div>
                    <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>超时</label>
                    <span className={`badge ${taskDetail.executionLog.timedOut ? 'badge-warning' : 'badge-success'}`}>
                      {taskDetail.executionLog.timedOut ? '是' : '否'}
                    </span>
                  </div>
                  <div>
                    <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>被终止</label>
                    <span className={`badge ${taskDetail.executionLog.killed ? 'badge-danger' : 'badge-success'}`}>
                      {taskDetail.executionLog.killed ? '是' : '否'}
                    </span>
                  </div>
                </div>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>标准输出大小</label>
                  <code style={{ fontSize: 12 }}>{(taskDetail.executionLog.stdout?.length ?? 0)} 字符</code>
                </div>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>标准错误大小</label>
                  <code style={{ fontSize: 12 }}>{(taskDetail.executionLog.stderr?.length ?? 0)} 字符</code>
                </div>
              </div>
            ) : (
              <div style={{ color: 'var(--fg-muted)', fontSize: 13, textAlign: 'center', padding: 32 }}>
                暂无执行日志
                <br />
                <span style={{ fontSize: 11 }}>任务完成或失败后将自动显示执行日志</span>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * `useSearchParams()` forces a client-side bailout during prerendering, so the
 * static export needs an explicit Suspense boundary around it.
 */
export default function TaskDetailPage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center h-64">
          <div className="spinner" style={{ width: 32, height: 32 }} />
        </div>
      }
    >
      <TaskDetailContent />
    </Suspense>
  );
}