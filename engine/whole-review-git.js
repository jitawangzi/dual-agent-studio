'use strict';
// Copied into each owned review mirror. Every Git read chooses that repository's
// byte-exact index snapshot explicitly, even if the native tool drops its env.
const fs=require('fs'),path=require('path'),{spawnSync}=require('child_process');
const operations={status:['status','--porcelain=v1','--untracked-files=all'],diff:['diff','--no-ext-diff','--no-textconv','--binary'],staged:['diff','--cached','--no-ext-diff','--no-textconv','--binary'],entries:['ls-files','--stage','-v']};
function readGit(directory,number,operation){
    const config=JSON.parse(fs.readFileSync(path.join(directory,'git-read.json')));
    if(!/^(0|[1-9][0-9]*)$/.test(number)||!Object.hasOwn(operations,operation)||!config.repositories[Number(number)])throw Error('WHOLE_REVIEW_GIT_READ_INVALID');
    const repo=config.repositories[Number(number)],index=path.join(directory,repo.index);
    if(!fs.statSync(index).isFile())throw Error('WHOLE_REVIEW_GIT_INDEX_MISSING');
    const env={...process.env,GIT_INDEX_FILE:index,GIT_OPTIONAL_LOCKS:'0'};
    // Inherited Git routing must not redirect a bound repository elsewhere.
    for(const name of ['GIT_DIR','GIT_WORK_TREE','GIT_COMMON_DIR'])delete env[name];
    const result=spawnSync('git',['--no-optional-locks','-c','diff.autoRefreshIndex=false','-c',`safe.directory=${repo.root.replace(/\\/g,'/')}`,...operations[operation]],{cwd:repo.root,windowsHide:true,env,encoding:null,timeout:60000,maxBuffer:256*1024*1024});
    if(result.error||result.status!==0)throw Error('WHOLE_REVIEW_GIT_READ_FAILED: '+(result.error?.message||result.stderr?.toString()||result.status));
    return result.stdout;
}
if(require.main===module){try{if(process.argv.length!==4)throw Error('WHOLE_REVIEW_GIT_READ_INVALID');process.stdout.write(readGit(__dirname,process.argv[2],process.argv[3]));}catch(e){process.stderr.write(e.message+'\n');process.exitCode=1;}}
module.exports={readGit};
