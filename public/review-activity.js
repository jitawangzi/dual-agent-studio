(function(root){
  'use strict';
  const labels={UNKNOWN:'未知（原生流未提供可确认的工具/模型状态）',EXECUTING_TOOL:'正在执行工具',WAITING_SUBAGENT:'等待子代理',WAITING_MODEL:'等待模型',WAITING_CLI_EXIT:'等待 CLI 退出及输出结束'};
  function describe(run,at=Date.now()){
    const a=run?.reviewActivity;
    if(!a||a.version!==1)return '最近活动：历史记录无可用遥测';
    const time=Date.parse(a.lastProgressAt),end=Date.parse(a.finishedAt),running=run.status==='RUNNING'&&a.status==='RUNNING';
    const elapsed=Number.isFinite(time)?Math.max(0,Math.floor(((running?at:Number.isFinite(end)?end:time)-time)/1000)):null;
    const failure=run.idleRecovery?.cause;
    const owner=a.provider==='codex'?`Codex · ${a.role==='dev'?'开发':'审查'} · `:'';
    return `${owner}最近有效活动：${Number.isFinite(time)?new Date(time).toLocaleString():'尚未观察到'} · ${labels[a.phase]||labels.UNKNOWN}\n`+
      `可观察进展静默：${elapsed===null?'未知':elapsed+' 秒'} · ${running?'运行中':'本次调用已结束或中断'} · 传输心跳不计入有效进展`+
      (failure?`\n最近恢复：${failure} · ${run.idleRecovery.state} · 已重启 ${run.reviewRestarts||0}/2 次`:'');
  }
  const api={describe};if(typeof module==='object'&&module.exports)module.exports=api;else root.ReviewActivityUI=api;
})(typeof window==='undefined'?globalThis:window);
