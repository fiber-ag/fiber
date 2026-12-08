"use client";

import "@xyflow/react/dist/style.css";
import { Background, BackgroundVariant, Controls, Handle, MiniMap, Position, ReactFlow, type Edge, type Node, type NodeProps } from "@xyflow/react";
import Link from "next/link";
import { useMemo, useState } from "react";
import type { Schema, Table } from "@/lib/database";

type TableData = { table: Table; fkCols: Set<string>; dim: boolean };
type TableNode = Node<TableData, "table">;

const W = 280;
const HEAD = 38;
const ROW = 26;
const GAP_X = 120;
const GAP_Y = 40;
const MAX_H = 2200;

function TableCard({ data }: NodeProps<TableNode>) {
  const { table, fkCols, dim } = data;
  return (
    <div className={`w-[280px] overflow-hidden rounded-md border border-line bg-bg text-[12px] transition-opacity ${dim ? "opacity-25" : ""}`}>
      <div className="flex h-[38px] items-center justify-between border-b border-line bg-surface px-3">
        <Link href={`/database?table=${encodeURIComponent(table.name)}`} className="nodrag font-mono text-[12.5px] font-medium text-ink hover:underline">
          {table.name}
        </Link>
        <span className="font-mono text-[11px] text-ink-faint">{table.rows.toLocaleString("en-US")} rows</span>
      </div>
      {table.columns.map((c) => (
        <div key={c.name} className="relative flex h-[26px] items-center gap-2 border-b border-line/60 px-3 last:border-b-0">
          <Handle type="target" position={Position.Left} id={c.name} className="!size-1.5 !min-w-0 !border-0 !bg-ink-faint" />
          <span className="w-3 shrink-0 text-center text-ink-faint" title={c.pk ? "Primary key" : fkCols.has(c.name) ? "Foreign key" : c.nullable ? "Nullable" : "Not null"}>
            {c.pk ? "⚿" : fkCols.has(c.name) ? "↗" : c.nullable ? "◇" : "◆"}
          </span>
          <span className={`truncate font-mono ${c.pk ? "text-ink" : "text-ink-soft"}`}>{c.name}</span>
          <span className="ml-auto shrink-0 truncate pl-2 font-mono text-[11px] text-ink-faint">{c.type}</span>
          <Handle type="source" position={Position.Right} id={c.name} className="!size-1.5 !min-w-0 !border-0 !bg-ink-faint" />
        </div>
      ))}
    </div>
  );
}

const nodeTypes = { table: TableCard };

/** Referenced tables sit left of the tables that point at them: each table's column is one past its deepest reference. */
function layout({ tables, fks }: Schema) {
  const refs = new Map<string, string[]>();
  for (const f of fks) if (f.from.table !== f.to.table) refs.set(f.from.table, [...(refs.get(f.from.table) ?? []), f.to.table]);
  const level = new Map<string, number>();
  const depth = (t: string, seen: Set<string>): number => {
    if (level.has(t)) return level.get(t)!;
    if (seen.has(t)) return 0;
    seen.add(t);
    const d = Math.max(-1, ...(refs.get(t) ?? []).map((r) => depth(r, seen))) + 1;
    level.set(t, d);
    return d;
  };
  const byLevel = new Map<number, Table[]>();
  for (const t of [...tables].sort((a, b) => b.columns.length - a.columns.length)) {
    const l = depth(t.name, new Set());
    byLevel.set(l, [...(byLevel.get(l) ?? []), t]);
  }
  // A level taller than MAX_H wraps into a second column, so the diagram stays roughly as wide as it is tall.
  const pos = new Map<string, { x: number; y: number }>();
  let x = 0;
  for (const l of [...byLevel.keys()].sort((a, b) => a - b)) {
    let y = 0;
    for (const t of byLevel.get(l)!) {
      const h = HEAD + t.columns.length * ROW;
      if (y > 0 && y + h > MAX_H) (x += W + GAP_X), (y = 0);
      pos.set(t.name, { x, y });
      y += h + GAP_Y;
    }
    x += W + GAP_X;
  }
  return pos;
}

/** Supabase-style schema visualizer: one card per table, a line from each foreign-key column to the column it references. */
export function SchemaGraph({ schema }: { schema: Schema }) {
  const [focus, setFocus] = useState<string | null>(null);
  const pos = useMemo(() => layout(schema), [schema]);
  const linked = useMemo(() => {
    if (!focus) return null;
    const s = new Set([focus]);
    for (const f of schema.fks) {
      if (f.from.table === focus) s.add(f.to.table);
      if (f.to.table === focus) s.add(f.from.table);
    }
    return s;
  }, [focus, schema]);

  const nodes: TableNode[] = schema.tables.map((t) => ({
    id: t.name,
    type: "table",
    position: pos.get(t.name)!,
    width: W,
    height: HEAD + t.columns.length * ROW,
    data: { table: t, fkCols: new Set(schema.fks.filter((f) => f.from.table === t.name).map((f) => f.from.column)), dim: !!linked && !linked.has(t.name) },
  }));
  const edges: Edge[] = schema.fks.map((f, i) => {
    const lit = focus === f.from.table || focus === f.to.table;
    return {
      id: `fk${i}`,
      source: f.from.table,
      sourceHandle: f.from.column,
      target: f.to.table,
      targetHandle: f.to.column,
      type: "smoothstep",
      animated: lit,
      style: { stroke: lit ? "var(--accent)" : "var(--ink-faint)", strokeWidth: lit ? 1.6 : 1, opacity: linked && !lit ? 0.15 : 1 },
    };
  });

  return (
    <div className="h-[calc(100dvh-150px)] min-h-[520px] overflow-hidden rounded-md border border-line bg-surface">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodeMouseEnter={(_, n) => setFocus(n.id)}
        onNodeMouseLeave={() => setFocus(null)}
        nodesConnectable={false}
        nodesDraggable={false}
        minZoom={0.1}
        fitView
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={18} size={1} color="var(--line)" />
        <Controls showInteractive={false} />
        <MiniMap pannable zoomable nodeColor="#e5e5e2" nodeStrokeColor="#858a88" maskColor="rgba(246,246,245,0.7)" />
      </ReactFlow>
    </div>
  );
}
