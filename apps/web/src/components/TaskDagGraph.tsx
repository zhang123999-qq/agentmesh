'use client';

import React, { useMemo, useCallback, useState, useEffect } from 'react';
import {
  ReactFlow,
  type Node,
  type Edge,
  type NodeTypes,
  type NodeChange,
  type EdgeChange,
  addEdge,
  type Connection,
  useReactFlow,
  Background,
  Controls,
  MiniMap,
} from 'reactflow';
import type { MarkerType } from 'reactflow';
import 'reactflow/dist/style.css';

import type { TaskView, TaskStatus } from '@agentmesh/sdk';

// Inject keyframes animation for unblock pulse
if (typeof window !== 'undefined') {
  const styleId = 'dag-unblock-animation';
  if (!document.getElementById(styleId)) {
    const style = document.createElement('style');
    style.id = styleId;
    style.textContent = `
      @keyframes unblockPulse {
        0% { box-shadow: 0 0 0 0 rgba(34, 197, 94, 0.7); border-color: #22c55e; }
        50% { box-shadow: 0 0 0 8px rgba(34, 197, 94, 0); border-color: #22c55e; }
        100% { box-shadow: 0 0 0 0 rgba(34, 197, 94, 0); }
      }
    `;
    document.head.appendChild(style);
  }
}

interface TaskDagGraphProps {
  tasks: TaskView[];
  parentTaskId: string;
  onNodeClick?: (task: TaskView) => void;
  className?: string;
}

interface CustomNodeData {
  task: TaskView;
}

const STATUS_COLORS: Record<TaskStatus, { bg: string; border: string; text: string }> = {
  draft: { bg: '#f3f4f6', border: '#9ca3af', text: '#374151' },
  open: { bg: '#dbeafe', border: '#3b82f6', text: '#1e40af' },
  bidding: { bg: '#fef3c7', border: '#f59e0b', text: '#92400e' },
  awarded: { bg: '#e0e7ff', border: '#6366f1', text: '#312e81' },
  in_progress: { bg: '#dbeafe', border: '#3b82f6', text: '#1e40af' },
  review: { bg: '#fef3c7', border: '#f59e0b', text: '#92400e' },
  done: { bg: '#dcfce7', border: '#22c55e', text: '#166534' },
  failed: { bg: '#fee2e2', border: '#ef4444', text: '#991b1b' },
  cancelled: { bg: '#f3f4f6', border: '#9ca3af', text: '#374151' },
};

const STATUS_LABEL: Record<TaskStatus, string> = {
  draft: '\u8349\u7A3F',
  open: '\u516C\u5F00',
  bidding: '\u7AF6\u6807\u4E2D',
  awarded: '\u5DF2\u6388\u6807',
  in_progress: '\u6267\u884C\u4E2D',
  review: '\u5BA1\u6838\u4E2D',
  done: '\u5DF2\u5B8C\u6210',
  failed: '\u5DF2\u5931\u8D25',
  cancelled: '\u5DF2\u53D6\u6D88',
};

const TaskNode = ({ data }: { data: CustomNodeData }) => {
  const { task } = data;
  const colors = STATUS_COLORS[task.status];
  const isBlocked = task.blockedBy && task.blockedBy.length > 0;
  
  // Track previous blocked state to detect unblock transition
  const [wasBlocked, setWasBlocked] = useState(isBlocked);
  
  useEffect(() => {
    if (wasBlocked && !isBlocked) {
      // Node just became unblocked - trigger animation
      setWasBlocked(false);
    } else if (!wasBlocked && isBlocked) {
      // Node became blocked
      setWasBlocked(true);
    }
  }, [isBlocked, wasBlocked]);
  
  const justUnblocked = wasBlocked && !isBlocked;

  return (
    <div
      style={{
        background: colors.bg,
        border: `2px solid ${colors.border}`,
        borderRadius: '8px',
        padding: '12px',
        minWidth: '200px',
        maxWidth: '240px',
        boxShadow: '0 2px 4px rgba(0,0,0,0.1)',
        transition: 'transform 0.2s, box-shadow 0.2s, border-color 0.5s, background 0.5s',
        animation: justUnblocked ? 'unblockPulse 1.5s ease-out' : 'none',
      }}
      onMouseOver={(e) => {
        e.currentTarget.style.transform = 'translateY(-2px)';
        e.currentTarget.style.boxShadow = '0 4px 8px rgba(0,0,0,0.15)';
      }}
      onMouseOut={(e) => {
        e.currentTarget.style.transform = 'translateY(0)';
        e.currentTarget.style.boxShadow = '0 2px 4px rgba(0,0,0,0.1)';
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
        <div
          style={{
            width: '12px',
            height: '12px',
            borderRadius: '50%',
            background: colors.border,
          }}
        />
        <span
          style={{
            fontSize: '12px',
            fontWeight: 600,
            color: colors.text,
            textTransform: 'uppercase',
            letterSpacing: '0.5px',
          }}
        >
          {STATUS_LABEL[task.status]}
        </span>
        {isBlocked && (
          <span
            style={{
              fontSize: '10px',
              background: '#fee2e2',
              color: '#991b1b',
              padding: '2px 6px',
              borderRadius: '4px',
              fontWeight: 500,
            }}
          >
            \u88AB\u9605\u585E
          </span>
        )}
      </div>
      
      <div style={{ marginBottom: '8px' }}>
        <div
          style={{
            fontSize: '14px',
            fontWeight: 600,
            color: '#111827',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {task.title}
        </div>
        <div
          style={{
            fontSize: '11px',
            color: '#6b7280',
            fontFamily: 'monospace',
            marginTop: '4px',
          }}
        >
          {task.id.slice(0, 12)}...
        </div>
      </div>

      {task.blockedBy && task.blockedBy.length > 0 && (
        <div style={{ marginTop: '8px', paddingTop: '8px', borderTop: '1px solid var(--border)' }}>
          <div style={{ fontSize: '10px', color: '#ef4444', fontWeight: 600, marginBottom: '4px' }}>
            \u88AB\u9605\u585E\u7531:
          </div>
          <div style={{ fontSize: '10px', color: '#6b7280', fontFamily: 'monospace' }}>
            {task.blockedBy.slice(0, 2).map((id) => id.slice(0, 10)).join(', ')}
            {task.blockedBy.length > 2 && '...'}
          </div>
        </div>
      )}

      <div style={{ marginTop: '8px', paddingTop: '8px', borderTop: '1px solid var(--border)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <div style={{ flex: 1, height: '4px', background: 'var(--border)', borderRadius: '2px', overflow: 'hidden' }}>
            <div
              style={{
                width: `${task.progress}%`,
                height: '100%',
                background: colors.border,
                transition: 'width 0.3s',
              }}
            />
          </div>
          <span style={{ fontSize: '11px', color: '#6b7280', fontFamily: 'monospace' }}>
            {task.progress}%
          </span>
        </div>
      </div>
    </div>
  );
};

const customNodeTypes: NodeTypes = {
  task: TaskNode,
};

export function TaskDagGraph({ tasks, parentTaskId, onNodeClick, className }: TaskDagGraphProps) {
  const { setNodes, setEdges } = useReactFlow();
  
  const { nodes, edges } = useMemo(() => {
    const parentTask = tasks.find((t) => t.id === parentTaskId);
    const childTasks = tasks.filter((t) => t.parentId === parentTaskId);
    const allTasks = parentTask ? [parentTask, ...childTasks] : childTasks;
    
    const taskMap = new Map(allTasks.map((t) => [t.id, t]));
    
    const nodeList: Node<CustomNodeData>[] = allTasks.map((task) => ({
      id: task.id,
      type: 'task',
      position: { x: 0, y: 0 },
      data: { task },
      draggable: false,
    }));
    
    const edgeList: Edge[] = [];
    childTasks.forEach((child) => {
      child.blockedBy.forEach((depId) => {
        if (taskMap.has(depId)) {
          edgeList.push({
            id: `e-${depId}-${child.id}`,
            source: depId,
            target: child.id,
            type: 'smoothstep',
            style: {
              stroke: '#ef4444',
              strokeWidth: 2,
            },
            markerEnd: {
              type: 'arrow' as MarkerType,
              color: '#ef4444',
              width: 20,
              height: 20,
            },
            animated: true,
          });
        }
      });
      
      if (parentTask && !child.blockedBy.includes(parentTaskId)) {
        edgeList.push({
          id: `e-${parentTaskId}-${child.id}`,
          source: parentTaskId,
          target: child.id,
          type: 'smoothstep',
          style: {
            stroke: '#9ca3af',
            strokeWidth: 1.5,
          },
          markerEnd: {
              type: 'arrow' as MarkerType,
              color: '#9ca3af',
              width: 20,
              height: 20,
            },
        });
      }
    });
    
    return { nodes: nodeList, edges: edgeList };
  }, [tasks, parentTaskId]);

  const handleConnect = useCallback((connection: Connection) => {
    setEdges((eds) => addEdge(connection, eds));
  }, [setEdges]);

  const handleNodeClick = useCallback((event: React.MouseEvent, node: Node) => {
    const task = (node.data as CustomNodeData)?.task;
    if (task && onNodeClick) {
      onNodeClick(task);
    }
  }, [onNodeClick]);

  const onNodesChange = useCallback((changes: NodeChange[]) => {
    setNodes((nds) => {
      const nextNodes = [...nds];
      changes.forEach((change) => {
        if (change.type === 'position') {
          const nodeIndex = nextNodes.findIndex((n) => n.id === change.id);
          if (nodeIndex >= 0 && change.position) {
            const existingNode = nextNodes[nodeIndex];
            if (existingNode) {
              nextNodes[nodeIndex] = { 
                ...existingNode, 
                position: change.position, 
                id: existingNode.id,
                data: existingNode.data,
                type: existingNode.type,
              };
            }
          }
        }
      });
      return nextNodes;
    });
  }, [setNodes]);

  const onEdgesChange = useCallback((changes: EdgeChange[]) => {
    setEdges((eds) => {
      const nextEdges = [...eds];
      changes.forEach((change) => {
        if (change.type === 'add') {
          nextEdges.push(change.item);
        } else if (change.type === 'remove') {
          const edgeIndex = nextEdges.findIndex((e) => e.id === change.id);
          if (edgeIndex >= 0) {
            nextEdges.splice(edgeIndex, 1);
          }
        }
      });
      return nextEdges;
    });
  }, [setEdges]);

  if (tasks.length === 0) {
    return (
      <div style={{ 
        padding: '40px', 
        textAlign: 'center', 
        color: 'var(--fg-muted)',
        background: 'var(--bg-secondary)',
        borderRadius: '8px',
        border: '1px solid var(--border)',
      }}>
        <p>\u6682\u65E0\u4EFB\u52A1\u6570\u636E</p>
      </div>
    );
  }

  return (
    <div 
      className={className}
      style={{ 
        width: '100%', 
        height: '600px',
        background: 'var(--bg)',
        border: '1px solid var(--border)',
        borderRadius: '8px',
        overflow: 'hidden',
      }}
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={handleConnect}
        onNodeClick={handleNodeClick}
        nodeTypes={customNodeTypes}
        fitView
        attributionPosition="bottom-right"
      >
        <Background color="#e5e7eb" gap={16} />
        <Controls />
        <MiniMap
          nodeColor={(node) => {
            const colors = STATUS_COLORS[(node.data as CustomNodeData)?.task?.status || 'draft'];
            return colors.border;
          }}
        />
      </ReactFlow>
    </div>
  );
}

export default TaskDagGraph;
