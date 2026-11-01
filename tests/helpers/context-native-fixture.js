'use strict';
const fs=require('fs'),path=require('path');
const {createFixture}=require('./studio-fixture');
const {Workflow}=require('../../engine/workflow');
const {invokeAgent}=require('../../engine/process-runner');
const quote=s=>"'"+s.replace(/'/g,"''")+"'";
// Owned fake executable; production bridge, stdin pump, session/schema validators,
// source packing, ledger and coordinator acceptance are all exercised unchanged.
function contextFixture(t,options={}) {
    const f=createFixture(t),control=path.join(f.root,'control.json'),capture=path.join(f.root,'calls.jsonl');
    fs.writeFileSync(path.join(f.workspace,'app.js'),"const fs = require('fs');\nmodule.exports = fs;\n");
    fs.writeFileSync(control,JSON.stringify(options));
    fs.writeFileSync(path.join(f.root,'agy.ps1'),`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$a=@($args);$cfg=Get-Content -Raw -LiteralPath ${quote(control)}|ConvertFrom-Json -AsHashtable
$i=[Array]::IndexOf($a,'--conversation');$resume=if($i -ge 0){$a[$i+1]}else{''}
$id=if($resume){$resume}elseif($cfg.reuseId){$cfg.reuseId}else{[guid]::NewGuid().ToString('D')}
$schema=Get-Content -Raw -LiteralPath $a[[Array]::IndexOf($a,'--json-schema')+1]|ConvertFrom-Json -AsHashtable
$p=([Console]::In.ReadToEnd()|ConvertFrom-Json).message.content
$part=@($p -split ([string][char]10)|Where-Object {$_.StartsWith('MATERIAL_PART ')})
$reconcile=@($p -split ([string][char]10)|Where-Object {$_.StartsWith('RECONCILIATION_REQUIRED ')})
$ack=@($p -split ([string][char]10)|Where-Object {$_.StartsWith('CHECKPOINT_ACK_REQUIRED ')})
$page=@($p -split ([string][char]10)|Where-Object {$_.StartsWith('PUBLIC_RECONCILIATION_REQUIRED ')})
$report=@{verdict='APPROVED';summary='Owned fake native review only';scopeComplete=$true;acceptanceComplete=$true;coverage=@('supplied fixture source and metadata');issues=@();verifications=@()}
if($ack.Count){
  $required=$ack[0].Substring(24)|ConvertFrom-Json -AsHashtable
  if($required.report){$report=$required.report}else{$report.scopeComplete=$false;$report.verdict='REJECTED';$report.coverage=@();$report.checkpointAcknowledgement=$required}
}
if($part.Count){$r=$part[0].Substring(14)|ConvertFrom-Json -AsHashtable;$report.materialPart=$r}
if($part.Count -and $cfg.pagingSummary){$report.summary=$r.partId+':'+('x'*[int]$cfg.pagingSummary)}
if($page.Count){$required=$page[0].Substring(31)|ConvertFrom-Json -AsHashtable;$report=@{verdict='APPROVED';scopeComplete=$true;acceptanceComplete=$false;summary='Owned independent page judgment: compared earlier and current public scope observations; no new conflict in this fixture. Global source acceptance pending.';coverage=@($required.coverageMarker);issues=@();verifications=@();acceptanceChecks=@()}}
if($part.Count -and $cfg.badReceipt){
  if($cfg.badReceipt -eq 'missing'){$null=$report.Remove('materialPart')}
  if($cfg.badReceipt -eq 'duplicate'){$report.materialPart.coverage=@($r.coverage)+@($r.coverage)}
  if($cfg.badReceipt -eq 'hash'){$report.materialPart.coverage=@('wrong-hash')}
}
if($cfg.issuePart -and $r.partId -eq $cfg.issuePart){$report.verdict='REJECTED';$report.issues=@(@{file='app.js';severity='HIGH';problem='Synthetic prior finding';evidence='Owned fixture only';acceptance='Independent verification required'})}
if($reconcile.Count){
  $required=$reconcile[0].Substring(24)|ConvertFrom-Json -AsHashtable
  $report=$required.report
  if(!$required.report.coverage[0].StartsWith('STUDIO_REVIEW_CONTEXT_')){$report.reconciliation=$required.receipt}
  if($cfg.badAttestation -eq 'missing'){$null=$report.Remove('reconciliation');$report.coverage=@()}
  if($cfg.badAttestation -eq 'issues'){$report.issues=@()}
  if($cfg.badAttestation -eq 'coverage'){if($report.reconciliation){$report.reconciliation.parts=@()}else{$report.coverage=@('STUDIO_REVIEW_CONTEXT_V3:reconciliation:'+(@{wrong='receipt'}|ConvertTo-Json -Compress))}}
  if($cfg.badAttestation -eq 'closure'){$report.verifications=@(@{id='BUG-0001';result='RESOLVED';evidence='False synthetic closure'})}
}
$phase=if($ack.Count){'checkpoint'}elseif($reconcile.Count){'reconciliation'}elseif($page.Count){'partition'}else{'source'}
$previous=if(Test-Path -LiteralPath ${quote(capture)}){@(Get-Content -LiteralPath ${quote(capture)}|ForEach-Object {$_|ConvertFrom-Json}|Where-Object {$_.phase -eq $phase}).Count}else{0}
if($phase -ne 'source'){
  $omit=$cfg[$phase+'Omissions']
  if($omit -and $previous -lt $omit){
    $null=$report.Remove('checkpointAcknowledgement');$null=$report.Remove('reconciliation')
    $report.coverage=@($report.coverage|Where-Object {!$_.StartsWith('STUDIO_REVIEW_CONTEXT_')})
    if($phase -eq 'checkpoint'){$report=@{acceptanceChecks=@();acceptanceComplete=$false;coverage=@();issues=@();scopeComplete=$false;summary='Receipt acknowledged for checkpoint transport. Validated public prior reports across parts 1 through 4 are preserved; no source re-reading claimed.';verdict='REJECTED';verifications=@()}}
  }
  if($cfg.maintenanceConcern -eq $phase){$report.issues=@(@{file='app.js';severity='HIGH';problem='New maintenance concern';evidence='Must not be corrected away';acceptance='Independent source review required'})}
  if($cfg.wrongMarker -eq $phase){$report.coverage=@($report.coverage|ForEach-Object {$_ -replace '[a-f0-9]{64}',('0'*64)})}
  if($cfg.malformedMarker -eq $phase -and $previous -eq 0){$report.coverage=@($report.coverage|ForEach-Object {if($_.StartsWith('STUDIO_REVIEW_CONTEXT_')){'STUDIO_REVIEW_CONTEXT_V3:'+$phase+':{'}else{$_}})}
  if($cfg.maintenanceMismatch -eq $phase){$id=[guid]::NewGuid().ToString('D')}
  if($cfg.maintenanceSchema -eq $phase){$schema=@{type='object';properties=@{}}}
}
# This deliberately models omission of undeclared fields, not a universal CLI behavior.
if($cfg.declaredOnly -eq $true -or $cfg.declaredOnly -eq $phase){foreach($key in @($report.Keys)){if(!$schema.properties.ContainsKey($key)){$report.Remove($key)}}}
$bad=$cfg.failPart -and $part.Count -and $r.partId -eq $cfg.failPart
if($bad -and $cfg.error -eq 'mismatch'){$id=[guid]::NewGuid().ToString('D')}
[IO.File]::AppendAllText(${quote(capture)},((@{id=$id;resume=$resume;arguments=$a;prompt=$p;phase=$phase;declaredCoverage=$schema.properties.ContainsKey('coverage')}|ConvertTo-Json -Depth 50 -Compress)+[char]10))
[Console]::Out.WriteLine((@{event='init';conversation_id=$id;init=@{json_schema=$schema}}|ConvertTo-Json -Depth 50 -Compress))
$status=if($bad -and $cfg.error -ne 'mismatch'){'ERROR'}else{'SUCCESS'}
if($cfg.maintenanceError -eq $phase){$status='ERROR'}
$errorMessage=$cfg.error
if($cfg.strictSchema -and @($schema.required|Where-Object {!$report.ContainsKey($_)}).Count){$status='ERROR';$errorMessage='Owned native fixture: missing required canonical schema fields'}
[Console]::Out.WriteLine((@{event='result';result=@{status=$status;conversation_id=$id;error=$errorMessage;response=($report|ConvertTo-Json -Depth 50 -Compress);structured_output=$report;json_schema=$schema}}|ConvertTo-Json -Depth 70 -Compress))
`);
    if(process.platform!=='win32')fs.writeFileSync(path.join(f.root,'agy'),'#!/bin/sh\nexec pwsh -NoProfile -File "$(dirname "$0")/agy.ps1" "$@"\n',{mode:0o755});
    const old=process.env.PATH;process.env.PATH=f.root+path.delimiter+old;t.after(()=>{process.env.PATH=old;});
    for(let i=1;i<9;i++)fs.writeFileSync(path.join(f.workspace,`file${i}.js`),`module.exports=${i};\n`);
    let gates=0,dev=0;
    const workflow=()=>new Workflow(f.store,{agent:async(req,opts)=>{if(req.role!=='review'){dev++;throw Error('DEV_MUST_NOT_RUN');}return invokeAgent(req,opts);},command:async()=>{gates++;return {code:0,stdout:'Owned fixture gate PASS',stderr:''};}});
    const w=workflow();
    const config={workspaceRoot:f.workspace,mode:'audit',taskPrompt:'Inspect all owned fixture modules',verifyCommand:'node --check app.js',reviewProvider:'antigravity',reviewModel:'gemini-3.8-flash-high',reviewReasoningEffort:'high',maxRounds:1,cleanRoundsRequired:1,reviewMaterials:{maxFiles:1},reviewContexts:{maxParts:4}};
    return {...f,w,workflow,config,control,calls:()=>fs.existsSync(capture)?fs.readFileSync(capture,'utf8').trim().split('\n').map(JSON.parse):[],counts:()=>({gates,dev}),set:v=>fs.writeFileSync(control,JSON.stringify(v))};
}
async function finish(w,r){w.launch(r);await w.active.promise;return w.store.read('runs',r.id);}
// Large owned source/report fixtures use the production Workflow, packer,
// validation and ledger with an in-process public-answer provider. Native bridge
// identity/schema/ERROR tests above remain separate; this invokes no real AGY.
function largeContextFixture(t,options={}) {
    const f=createFixture(t),C=require('../../engine/review-contexts'),{hash}=require('../../engine/run-store');
    const crypto=require('crypto'),calls=[],reports=[];let run;
    const paths=Array.from({length:options.fileCount||167},(_,i)=>i?`file${i}.js`:'app.js');
    paths.forEach((name,i)=>fs.writeFileSync(path.join(f.workspace,name),
        Array.from({length:i?75:320},(_,n)=>`// Owned module ${i} line ${n}: ${'bounded fixture source '.repeat(8)}\n`).join('')+`module.exports=${i};\n`));
    const w=new Workflow(f.store,{command:async()=>({code:0,stdout:'Owned size fixture gate PASS',stderr:''}),agent:async req=>{
        assertReview(req);
        const file=C.sessionFile(w,run,req.sessionId);let id;
        if(fs.existsSync(file))id=JSON.parse(fs.readFileSync(file)).id;
        else {id=crypto.randomUUID();fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify({version:1,provider:'antigravity',role:'review',workspaceRoot:run.workspaceRoot,sessionId:req.sessionId,schemaPolicy:require('../../engine/agy-review-output.js').reviewOutput().familyPolicy,state:'CAPTURED',id}));}
        const line=prefix=>req.prompt.split('\n').find(l=>l.startsWith(prefix))?.slice(prefix.length);
        let report;
        if(line('CHECKPOINT_ACK_REQUIRED ')){const required=JSON.parse(line('CHECKPOINT_ACK_REQUIRED '));report=required.report||{verdict:'REJECTED',scopeComplete:false,summary:'Owned checkpoint receipt',coverage:[],issues:[],verifications:[],checkpointAcknowledgement:required};}
        else if(line('PUBLIC_RECONCILIATION_REQUIRED ')){
            const required=JSON.parse(line('PUBLIC_RECONCILIATION_REQUIRED '));report={verdict:'APPROVED',scopeComplete:true,acceptanceComplete:false,summary:'Owned public judgment: reconciled supplied observations and prior page interactions; no additional fixture concern. Global acceptance pending.',coverage:[required.coverageMarker],issues:[],verifications:[],acceptanceChecks:[]};options.page?.(report,calls.length);
        }
        else if(line('RECONCILIATION_REQUIRED ')){
            const required=JSON.parse(line('RECONCILIATION_REQUIRED '));report=structuredClone(required.report);
            if(!report.coverage[0].startsWith('STUDIO_REVIEW_CONTEXT_'))report.reconciliation=required.receipt;
            options.reconcile?.(report);
        } else {
            const receipt=JSON.parse(line('MATERIAL_PART '));
            const sources=req.prompt.split('\n').filter(l=>l.startsWith('SOURCE_FILE_DATA ')).map(l=>JSON.parse(l.slice(17)));
            const targets=[...new Set(sources.map(s=>s.path))];
            report={summary:`${receipt.partId}: ${targets.join(', ')}. `+Array.from({length:6},(_,i)=>`Verified owned interaction ${i} for ${receipt.partId}: default-off observation, bounded counters, lifecycle cleanup and conservative source limitations. `).join(''),
                verdict:'APPROVED',scopeComplete:true,acceptanceComplete:true,coverage:targets.length?targets:['Owned metadata frontier'],
                coverageDetails:(targets.length?targets:['Owned metadata frontier']).map(target=>({target,status:'CHECKED',checks:`${receipt.partId} ${target}: `+'Verified source and metadata boundary; no claim about deployment or unsupplied runtime behavior. '.repeat(6),limitations:'Only supplied source; no deployed network or production workload claim.'})),
                issues:[],verifications:[],acceptanceChecks:[],materialPart:receipt};
            options.part?.(report,reports.length);
            reports.push(structuredClone(report));
        }
        calls.push({prompt:req.prompt,report:structuredClone(report),id});
        return JSON.stringify(report);
    }});
    function assertReview(req){if(req.role!=='review')throw Error('DEV_MUST_NOT_RUN');}
    const config={workspaceRoot:f.workspace,mode:'audit',taskPrompt:'Independently inspect every owned source and metadata part. '+(options.framing||''),verifyCommand:'node --check app.js',reviewProvider:'antigravity',reviewModel:'gemini-3.8-flash-high',reviewReasoningEffort:'high',maxRounds:1,cleanRoundsRequired:1,reviewOutputCorrections:0,
        reviewMaterials:{maxPromptChars:100000,maxFileChars:65000,maxFiles:4,maxParts:128},reviewContexts:{maxParts:4}};
    run=w.create(config);
    return {...f,w,run,config,calls,reports,hash};
}
module.exports={contextFixture,largeContextFixture,finish};
