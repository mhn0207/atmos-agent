const MAP: Record<string, { label: string; cls: string }> = {
  product: { label: '产', cls: 'bg-primary/20 text-primary' },
  产品: { label: '产', cls: 'bg-primary/20 text-primary' },
  architect: { label: '架', cls: 'bg-info/20 text-info' },
  架构师: { label: '架', cls: 'bg-info/20 text-info' },
  engineer: { label: '工', cls: 'bg-warning/15 text-warning' },
  工程师: { label: '工', cls: 'bg-warning/15 text-warning' },
  tester: { label: '测', cls: 'bg-destructive/15 text-destructive' },
  测试: { label: '测', cls: 'bg-destructive/15 text-destructive' },
  orchestrator: { label: '编', cls: 'bg-accent text-foreground' },
  编排器: { label: '编', cls: 'bg-accent text-foreground' },
};

export const AGENT_NAME: Record<string, string> = { product: '产品', architect: '架构师', engineer: '工程师', tester: '测试', orchestrator: '编排器' };

export function AgentAvatar({ agent }: { agent: string }) {
  const m = MAP[agent] || MAP.orchestrator;
  return (
    <div title={AGENT_NAME[agent] || agent} className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] text-[12px] font-bold ${m.cls}`}>
      {m.label}
    </div>
  );
}
