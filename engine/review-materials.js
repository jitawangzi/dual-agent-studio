'use strict';
// Deterministic, read-only source packaging. Artifacts live in the existing RunStore.
const fs = require('fs');
const path = require('path');
const { TextDecoder } = require('util');
const { hash, workspaceKey, atomicJson } = require('./run-store');
const { compareManifests } = require('./source-manifest');

const VERSION = 5;
const CONTEXT_DEPTH = 1;
const { packageSources, DEFAULT_MAX_PARTS, MAX_PARTS, fixedPromptBudget } = require('./review-packages');
const LIMITS = { maxPromptChars: 150000, maxFileChars: 65000, maxFiles: 80, maxParts: DEFAULT_MAX_PARTS };
const DIRS = /^(?:\.git|\.studio|\.ai-workspace|\.codex|\.agents|\.aws|\.ssh|node_modules|vendor|target|build|dist|out|coverage|logs?|sessions?|runtime|owners?|ownership|permissions?|\.venv|venv|__pycache__|\.gradle|\.idea|\.next)$/i;
const SECRET = /(?:^|[/. _-])(?:credentials?|secrets?|private|jdbc|keystore|truststore|id_rsa|id_ed25519|owners?|ownership|permissions?)(?:[/. _-]|$)|(?:^|\/)\.env(?:[./_-]|$)|\.(?:pem|key|p12|pfx|jks|keystore)$/i;
const TEXT = /\.(?:[cm]?jsx?|tsx?|java|proto|kt|kts|py|go|rs|c|h|cpp|hpp|cs|rb|php|ps1|psm1|sh|bat|cmd|html|css|scss|md|txt|json|xml|ya?ml|toml|properties|sql|graphql|csv|snap)$/i;
const runtimeConfiguration = file => /(?:^|\/)(?:env(?:[._-][^/]*)?\.properties|log4j2(?:[._-][^/]*)?\.xml|logback(?:[._-][^/]*)?\.xml)$/i.test(file);
const RUNTIME_RECORD = /(?:^|\/)(?:projects\.json|review-mailbox\.json.*|requirement-discussion\.json.*|(?:[^/]*[._-])?(?:logs?|sessions?|runtime|registry|checkpoint)(?:[._-][^/]*)?\.(?:jsonl?|txt|log))$/i;
const sort = values => [...values].sort();
const HASH_FILE_BYTES = 4 * 1024 * 1024;
const HASH_TOTAL_BYTES = 256 * 1024 * 1024;
function relative(value) {
    if (typeof value !== 'string' || !value || value.length > 1024 || /[\x00-\x1f\x7f:\\]/.test(value) || path.posix.isAbsolute(value) ||
        value.split('/').some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p))) throw new Error('INVALID_MATERIAL_PATH');
    return value;
}
function safeContext(file) {
    return /^\.ai-workspace\/context\/[a-z0-9][a-z0-9-]{0,63}\.md$/.test(file) &&
        !SECRET.test(file) && !/(?:runtime|registry|session|logs?|owner|permission|credential|secret)/i.test(path.posix.basename(file));
}
function excludedDirectory(file) {
    // Only log/logs package segments inside a conventional JVM source root are
    // exceptions. Runtime trees and ownership/secret names retain their denial.
    const parts=file.split('/');
    return parts.some((part,i)=>DIRS.test(part) &&
        !(/^logs?$/i.test(part) && /(?:^|\/)src\/(?:main|test)\/java\//.test(parts.slice(0,i+1).join('/')+'/')));
}
function denied(file, explicit = false) {
    if (explicit && safeContext(file)) return null;
    if (excludedDirectory(file)) return 'EXCLUDED_DIRECTORY';
    if (RUNTIME_RECORD.test(file)) return 'RUNTIME_RECORD';
    // Ownership implementation source is reviewable; runtime owner records are not.
    const implementation = /\.(?:[cm]?jsx?|tsx?|java|kt|py|go|rs|cs|ps1|psm1)$/i.test(file);
    if ((SECRET.test(file) && !(implementation && /(?:^|\/)\w+(?:-owner|-ownership|-permissions)\.[^.]+$/i.test(file))) || /(?:^|\/)\.[^/]+/.test(file)) return 'SECRET_OR_RUNTIME_PATH';
    if (!TEXT.test(file) && !/^(?:Makefile|Dockerfile)$/.test(path.posix.basename(file))) return 'UNSUPPORTED_OR_BINARY_TYPE';
    // Runtime application configuration is not safe review context. Fixtures/examples
    // and build metadata are allowed, subject to the content check below.
    if (/\.(?:ya?ml|properties|xml|toml)$/i.test(file) && !/(?:^|\/)(?:tests?|fixtures?|resources|docs|examples?)\//i.test(file) &&
        !/(?:^|\/)(?:pom\.xml|build\.gradle(?:\.kts)?|Cargo\.toml|pyproject\.toml)$/.test(file)) return 'RUNTIME_CONFIG';
    return null;
}
function options(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['paths', ...Object.keys(LIMITS)].includes(k))) throw new Error('INVALID_MATERIAL_CONFIG');
    const result = { ...LIMITS, paths: [] };
    for (const key of Object.keys(LIMITS)) if (input[key] !== undefined) {
        if (!Number.isInteger(input[key]) || input[key] < (key === 'maxFiles' || key === 'maxParts' ? 1 : 1000) || input[key] > (key === 'maxParts' ? MAX_PARTS : LIMITS[key])) throw new Error('INVALID_MATERIAL_LIMIT');
        result[key] = input[key];
    }
    if (input.paths !== undefined) {
        if (!Array.isArray(input.paths) || input.paths.length > 80) throw new Error('INVALID_MATERIAL_SELECTION');
        result.paths = sort(new Set(input.paths.map(p => {
            relative(p);
            if (denied(p,true)) throw new Error(`UNSAFE_MATERIAL_SELECTION: ${p}`);
            return p;
        })));
    }
    return result;
}
function safeFile(root, file) {
    relative(file);
    let target = root;
    for (const part of file.split('/')) {
        target = path.join(target, part);
        if (fs.lstatSync(target).isSymbolicLink()) throw new Error('LINK_NOT_ALLOWED');
    }
    const actual = fs.realpathSync(target), rel = path.relative(root, actual);
    if (rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel) || !fs.statSync(actual).isFile()) throw new Error('WORKSPACE_ESCAPE_OR_NON_FILE');
    return actual;
}
async function manifest(workspace, signal, explicitPaths = []) {
    const root = fs.realpathSync(workspace), entries = [], legacyEntries = [];
    let directories = 0, hashedBytes = 0;
    function walk(dir, depth) {
        if (depth > 32 || ++directories > 10000) throw new Error('MATERIAL_DEPTH_OR_DIRECTORY_LIMIT');
        if (dir) {
            let current = root;
            for (const part of dir.split('/')) {
                current = path.join(current,part);
                if (fs.lstatSync(current).isSymbolicLink()) throw new Error('LINK_NOT_ALLOWED');
            }
            const real = fs.realpathSync(current), rel = path.relative(root,real);
            if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..'+path.sep)) throw new Error('WORKSPACE_ESCAPE');
        }
        for (const item of fs.readdirSync(path.join(root, dir), { withFileTypes: true }).sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
            if (signal?.aborted) throw new Error('RUN_CANCELLED');
            const file = dir ? `${dir}/${item.name}` : item.name;
            if (RUNTIME_RECORD.test(file)) continue;
            if (entries.length >= 50000) throw new Error('MATERIAL_FILE_LIMIT');
            relative(file);
            const stat = fs.lstatSync(path.join(root, file));
            if (stat.isSymbolicLink()) { entries.push({ path:file, kind:'symlink', reason:'LINK_NOT_ALLOWED', sha256:null, size:stat.size, mode:stat.mode }); continue; }
            if (item.isDirectory()) {
                if (!excludedDirectory(file) && !item.name.startsWith('.') && !SECRET.test(file)) walk(file, depth + 1);
                continue; // Never enumerate excluded trees, including ownership registries.
            }
            const reason = denied(file) || (stat.size > HASH_FILE_BYTES ? 'HASH_SIZE_LIMIT' : null);
            const entry = { path:file, kind:'file', mode:stat.mode, size:stat.size, sha256:null };
            if (reason) { entry.reason = reason; entry.metadata = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`; }
            else {
                hashedBytes += stat.size;
                if (hashedBytes > HASH_TOTAL_BYTES) throw new Error('MATERIAL_HASH_BUDGET_EXCEEDED');
                const digest = require('crypto').createHash('sha256');
                const fd = fs.openSync(safeFile(root, file), 'r');
                try {
                    const buffer = Buffer.alloc(65536);
                    let count;
                    while ((count = fs.readSync(fd,buffer,0,buffer.length,null))) digest.update(buffer.subarray(0,count));
                } finally { fs.closeSync(fd); }
                entry.sha256 = digest.digest('hex');
            }
            entries.push(entry);
            // Exact v3 hashing projection lets an unchanged historical gate be
            // reused. The strong workflow snapshot also covers these proto bytes.
            legacyEntries.push(/\.proto$/i.test(file) && !denied(file) ? {...entry,sha256:null,reason:'UNSUPPORTED_OR_BINARY_TYPE',metadata:`${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`} : entry);
        }
    }
    walk('', 0);
    // Exact opt-in only: never enumerate the hidden workspace or its registry.
    for (const file of sort(new Set(explicitPaths.filter(safeContext)))) {
        const actual = safeFile(root,file), stat = fs.statSync(actual);
        if (stat.size > HASH_FILE_BYTES) entries.push({path:file,kind:'file',mode:stat.mode,size:stat.size,sha256:null,reason:'HASH_SIZE_LIMIT'});
        else entries.push({path:file,kind:'file',mode:stat.mode,size:stat.size,sha256:hash(fs.readFileSync(actual))});
    }
    entries.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
    const legacyMap=new Map(legacyEntries.map(e=>[e.path,e]));
    const legacy=entries.map(e=>legacyMap.get(e.path)||e);
    return { version:VERSION, workspaceKey:workspaceKey(root), entries, complete:true, snapshot:hash(JSON.stringify(entries)),legacySnapshot:hash(JSON.stringify(legacy)) };
}
function gateMatches(gate, current) {
    return !gate.materialSourceIdentity || gate.materialSourceIdentity===current.snapshot ||
        (!gate.materialPolicyVersion && gate.materialSourceIdentity===current.legacySnapshot);
}
function same(a, b) { return a.snapshot === b.snapshot && a.workspaceKey === b.workspaceKey; }
function content(root, entry, config) {
    if (entry.reason) throw new Error(entry.reason);
    if(runtimeConfiguration(entry.path) && !/(?:^|\/)(?:tests?|fixtures?|examples?)\//i.test(entry.path))throw new Error('RUNTIME_CONFIG');
    const bytes = fs.readFileSync(safeFile(root, entry.path));
    if (hash(bytes) !== entry.sha256) throw new Error('SOURCE_CHANGED_DURING_MATERIALS');
    if (bytes.includes(0)) throw new Error('BINARY_CONTENT');
    let text;
    try { text = new TextDecoder('utf-8', { fatal:true, ignoreBOM:true }).decode(bytes); } catch { throw new Error('NON_UTF8_CONTENT'); }
    if (sensitive(text, entry.path)) throw new Error('POSSIBLE_SECRET_CONTENT');
    return text;
}
function jdbcLiteralRanges(text, file) {
    // Deliberately finite Java grammar, not a URL sanitizer or filename override.
    // Unicode escapes preprocess Java lexical structure; text blocks need a real
    // parser. Neither receives an exception, even for otherwise safe literals.
    if (!/(?:^|\/)src\/(?:main|test)\/java\/.+\.java$/.test(file || '') || /\\u+[0-9a-f]{4}|"""/i.test(text)) return [];
    const testSource = /(?:^|\/)src\/test\/java\//.test(file), code = [];
    const lex = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|[A-Za-z_$][\w$]*|[^\s]/g;
    for (const m of text.matchAll(lex)) if (!m[0].startsWith('//') && !m[0].startsWith('/*')) code.push({value:m[0],start:m.index,end:m.index+m[0].length});
    const at = i => code[i]?.value, ranges = [], loops = [];
    const prefix='jdbc:mysql://', quoted=suffix=>JSON.stringify(prefix+suffix);
    const tails = new Set(['"socketTimeout=0"','"connectTimeout=3000"','"autoReconnect=true"','"socketFactory=custom"','"propertiesTransform=custom"']);
    if (testSource) for (let i=0;i<code.length;i++) {
        if (at(i)!=='for' || at(i+1)!=='(' || at(i+2)!=='String' || !/^[A-Za-z_$][\w$]*$/.test(at(i+3)||'') ||
            [':','new','String','[',']','{'].some((v,j)=>at(i+4+j)!==v)) continue;
        const variable=at(i+3); let j=i+10, count=0;
        while(tails.has(at(j))) { count++; j++; if(at(j)!==',')break; j++; }
        if (!count || at(j)!=='}' || at(j+1)!==')' || at(j+2)!=='{') continue;
        const start=j+3; let depth=1; j=start;
        for(;j<code.length && depth;j++) { if(at(j)==='{')depth++; if(at(j)==='}')depth--; }
        if(depth)continue;
        const end=j-1;
        // The loop-local tail may only be consumed by the exact URL expression.
        // Assignments, shadowing, mutations and other dynamic uses fail closed.
        if(code.slice(start,end).some((t,k)=>t.value===variable &&
            !(at(start+k-1)==='+' && at(start+k-2)===quoted('localhost/test?') && at(start+k+1)===','))) continue;
        loops.push({start,end,variable});
    }
    for(let i=0;i<code.length;i++) {
        const literal=at(i);
        const structural=literal===quoted('') && at(i-3)==='.' && at(i-2)==='startsWith' && at(i-1)==='(' && at(i+1)===')';
        const validationArgument=at(i-2)==='validateUrl' && at(i-1)==='(';
        const synthetic=testSource && validationArgument && [quoted('localhost/test'),quoted('host1,host2/test'),JSON.stringify('jdbc:'+'mysql:loadbalance://localhost/test')].includes(literal) && at(i+1)===',';
        const finiteQuery=testSource && validationArgument && literal===quoted('localhost/test?') && at(i+1)==='+' && at(i+3)===',' &&
            loops.some(loop=>i>=loop.start && i<loop.end && at(i+2)===loop.variable);
        if(structural || synthetic || finiteQuery)ranges.push(code[i]);
    }
    return ranges;
}
function sensitive(text, sourcePath = null) {
    const secrets = /-----BEGIN [^-]*(?:PRIVATE KEY|CERTIFICATE)-----|(?:password|api[_-]?key|client[_-]?secret|access[_-]?token)["']?\s*[=:]\s*["']?(?!\$|process\.|env\.|<|["']|null\b|false\b|true\b)[a-z0-9+/_=-]{12,}/i;
    if (secrets.test(text)) return true;
    // Classification only: transport always retains the original bytes/lines.
    // No source context is supplied for gate output, so it gets no exceptions.
    let residual='', end=0;
    const ranges=jdbcLiteralRanges(text,sourcePath);
    // A raw, exactly delimited MySQL protocol prefix has no endpoint/database/auth.
    // Only JS string syntax and Markdown inline code qualify. Never decode to
    // grant an exception; complete URLs and all other markers remain residual.
    const js=/\.[cm]?js$/.test(sourcePath||'');
    const bare=js ? /(["'])([^"'\r\n\\]*)\1/g : /\.md$/.test(sourcePath||'') ? /`([^`\r\n\\]*)`/g : null;
    if(bare)for(const m of text.matchAll(bare))if(m[js?2:1]==='jdbc:mysql://')ranges.push({start:m.index,end:m.index+m[0].length});
    for(const range of ranges.sort((a,b)=>a.start-b.start)) { residual+=text.slice(end,range.start); end=range.end; }
    residual+=text.slice(end);
    for(let pass=0;pass<8;pass++) {
        if (/jdbc:[a-z][a-z0-9_-]*:/i.test(residual)) return true;
        const decoded=residual.replace(/\\u+([0-9a-f]{4})|\\x([0-9a-f]{2})|%([0-9a-f]{2})/gi,(_,u,x,p)=>String.fromCharCode(parseInt(u||x||p,16)))
            .replace(/\\([\\/:])/g,'$1');
        if(decoded===residual)return false;
        residual=decoded;
    }
    return true; // Excessive nested encoding is unknown, never certified safe.
}
// Small lexical reader, not a compiler. Ignore comments/string contents when
// discovering executable imports; fixture source strings must not become imports.
function tokens(text) {
    const out=[]; let i=0;
    while (i<text.length) {
        const c=text[i];
        if (/\s/.test(c)) { i++; continue; }
        if (text.startsWith('//',i)) { const end=text.slice(i).search(/[\r\n]/);i=end<0?text.length:i+end+1;continue; }
        if (text.startsWith('/*',i)) { const end=text.indexOf('*/',i+2);i=end<0?text.length:end+2;continue; }
        if (c==='"'||c==="'"||c==='`') {
            const quote=c; let value='',valid=quote!=='`'; i++;
            while(i<text.length && text[i]!==quote) {
                if(text[i]==='\\') {
                    i++; const escaped=text[i++];
                    if (escaped==='n') value+='\n'; else if(escaped==='r')value+='\r';else if(escaped==='t')value+='\t';
                    else if(escaped===quote||escaped==='\\'||escaped==='/')value+=escaped;
                    else { valid=false; value+=escaped||''; }
                } else value+=text[i++];
            }
            if(i>=text.length)valid=false;else i++;
            out.push({kind:valid?'string':'dynamic',value});continue;
        }
        const previous=out.at(-1)?.value;
        if(c==='/' && (!previous || ['=','(',',',':','[','{','return','!',';'].includes(previous))) {
            let j=i+1,bracket=false;
            for(;j<text.length&&text[j]!=='\n';j++) {
                if(text[j]==='\\'){j++;continue;}
                if(text[j]==='[')bracket=true;if(text[j]===']')bracket=false;
                if(text[j]==='/'&&!bracket){j++;while(/[a-z]/i.test(text[j]||'')&&j<text.length)j++;break;}
            }
            i=j;out.push({kind:'regex',value:'REGEX'});continue;
        }
        const word=/^[A-Za-z_$][\w$]*/.exec(text.slice(i));
        if(word){out.push({kind:'word',value:word[0]});i+=word[0].length;}
        else {out.push({kind:'punct',value:c});i++;}
    }
    return out;
}
function dependencies(file, text, entries) {
    const found = new Set(), fixtures = new Set(), gaps = [], external = [];
    const code=tokens(text), at=i=>code[i]?.value;
    const packageAt=code.findIndex(t=>t.value==='package');
    let javaPackage='';if(/\.java$/.test(file))for(let i=packageAt+1;packageAt>=0&&i<code.length&&at(i)!==';';i++)javaPackage+=at(i);
    const resolve = (raw, bases, fixture = false, resourceKind = 'STATIC_FILESYSTEM_READ') => {
        if(fixture && runtimeConfiguration(raw) && !/(?:^|\/)(?:tests?|fixtures?)\//i.test(file)) {
            external.push({path:file,reference:raw,resourceKind,candidates:bases.map(target=>({path:target,present:entries.has(target)})),reason:'RUNTIME_CONFIGURATION_UNVERIFIED',coverage:'NOT_SUPPLIED',boundary:'Only declared module/package candidates checked; runtime classpath, jars and filesystem overrides are unverified. No runtime lookup or credentials acquired.'});return;
        }
        const matches = sort(new Set(bases.filter(p => entries.has(p))));
        if (matches.length === 1) { found.add(matches[0]); if(fixture)fixtures.add(matches[0]); }
        else gaps.push({ path:file, reference:raw, reason:matches.length ? 'AMBIGUOUS_LOCAL_DEPENDENCY' : 'UNRESOLVED_LOCAL_DEPENDENCY',...(fixture?{requiredFixture:true}:{}) });
    };
    if (/\.[cm]?[jt]sx?$/.test(file)) {
        for (let i=0;i<code.length;i++) {
            const word=at(i); let raw;
            if (['require','import'].includes(word) && at(i-1)!=='.' && at(i+1)==='(') {
                if(code[i+2]?.kind!=='string'||at(i+3)!==')') { gaps.push({path:file,reference:word+'(dynamic)',reason:'DYNAMIC_DEPENDENCY_REQUIRES_REVIEW'});continue; }
                raw=at(i+2);
            } else if (['from','import'].includes(word) && code[i+1]?.kind==='string') raw=at(i+1);
            if(raw===undefined)continue;
            if (/^(?:\/|[a-z]:|file:|[@~]\/|#)/i.test(raw)) {gaps.push({path:file,reference:raw,reason:'UNRESOLVED_ABSOLUTE_OR_ALIAS_IMPORT'});continue;}
            if (!raw.startsWith('.')) {external.push({path:file,reference:raw,reason:'PLATFORM_OR_PACKAGE_IMPORT_NOT_COPIED'});continue;}
            const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), raw));
            if (base.startsWith('../') || denied(base + (path.posix.extname(base) ? '' : '.js'))) { gaps.push({path:file,reference:raw,reason:'UNSAFE_LOCAL_DEPENDENCY'}); continue; }
            resolve(raw, [base, ...['.js','.cjs','.mjs','.ts','.tsx','.jsx','.json','/index.js','/index.ts'].map(e => base + e)]);
        }
    }
    if (/\.java$/.test(file)) {
        const pkg=javaPackage;
        // Absence-only selection: never infer a member slice or resolve dispatch.
        // Remove import declarations from the usage tokens, not from source bytes.
        // Unicode preprocessing, text blocks and unknown lexical forms keep context.
        const body=[];let inImport=false;
        for(const token of code){if(token.value==='import')inImport=true;else if(!inImport)body.push(token);if(inImport&&token.value===';')inImport=false;}
        const dynamicLookup=new Set(['forName','loadClass','findClass','getMethod','getDeclaredMethod','getField','getDeclaredField','newInstance','invoke','invokeExact','MethodHandles','ServiceLoader','ScriptEngine']);
        const uncertain=/\\u+[0-9a-f]{4}|"""/i.test(text)||code.some(t=>['dynamic','regex'].includes(t.kind))||inImport||
            body.some(t=>t.kind==='word'&&dynamicLookup.has(t.value));
        for (let i=0;i<code.length;i++) {
            if(at(i)!=='import')continue;
            let imported='';for(let j=i+1;j<code.length&&at(j)!==';';j++)imported+=at(j);
            const isStatic=imported.startsWith('static');if(isStatic)imported=imported.slice(6);
            const wildcard=imported.endsWith('.*');if(wildcard)imported=imported.slice(0,-2);
            const name=imported.split('.').at(-1);
            const used=body.some(t=>t.kind==='word'&&t.value===name);
            const stringUse=body.some(t=>t.kind==='string'&&t.value.includes(name));
            const unused=!wildcard&&!uncertain&&!used&&!stringUse&&/^[A-Za-z_$][\w$]*$/.test(name);
            // Nested types and static members belong to the longest existing
            // enclosing compilation unit, not a fictitious Type/Nested.java.
            let candidate=imported, matches=[];
            while(candidate) {
                const suffix=candidate.replace(/\./g,'/')+'.java';
                matches=sort([...entries.keys()].filter(p=>p.endsWith('/'+suffix)||p===suffix));
                if(matches.length)break;
                candidate=candidate.includes('.')?candidate.slice(0,candidate.lastIndexOf('.')):'';
            }
            if (wildcard && !matches.length) {
                const dir = imported.replace(/\./g,'/') + '/';
                const local = sort([...entries.keys()].filter(p=>p.endsWith('.java')&&
                    (path.posix.dirname(p)+'/'===dir || (path.posix.dirname(p)+'/').endsWith('/'+dir))));
                if (local.length) { for (const p of local) found.add(p); continue; }
            }
            if (matches.length === 1) {
                if(unused)external.push({path:file,reference:imported,target:matches[0],reason:'UNUSED_EXPLICIT_JAVA_IMPORT',coverage:'NOT_SUPPLIED_UNLESS_SELECTED',
                    selectionContract:'Import declaration retained byte-exact. No identifier use outside imports and no matching string, wildcard, recognized dynamic lookup or uncertain Java lexical form. Comments are non-executable. Arbitrary runtime lookup is not resolved; no whole-project semantics, member/dispatch inference, compiler validation or regeneration parity claimed. Select target if independent review needs it.'});
                else found.add(matches[0]);
            }
            else if (matches.length > 1) gaps.push({path:file,reference:imported,reason:'JAVA_IMPORT_REQUIRES_EXPLICIT_SELECTION'});
            else {
                if (pkg && imported.startsWith(pkg.split('.').slice(0,2).join('.')+'.')) gaps.push({path:file,reference:imported,reason:'UNRESOLVED_LOCAL_JAVA_IMPORT'});
                else external.push({path:file,reference:imported,reason:'EXTERNAL_JAVA_IMPORT_NOT_COPIED'});
            }
        }
        const words = new Set(body.filter(t=>t.kind==='word').map(t=>t.value));
        if (pkg) for (const p of entries.keys()) if (p !== file && path.posix.dirname(p) === path.posix.dirname(file) && /\.java$/.test(p) &&
            words.has(path.posix.basename(p, '.java'))) found.add(p);
    }
    if(/\.proto$/.test(file))for(let i=0;i<code.length;i++)if(at(i)==='import') {
        const j=['public','weak'].includes(at(i+1))?i+2:i+1;
        if(code[j]?.kind!=='string'){gaps.push({path:file,reference:'import(dynamic)',reason:'UNRESOLVED_PROTO_IMPORT'});continue;}
        if(at(j).startsWith('google/protobuf/'))external.push({path:file,reference:at(j),reason:'EXTERNAL_PROTO_IMPORT_NOT_COPIED'});
        else resolve(at(j),[path.posix.normalize(path.posix.join(path.posix.dirname(file),at(j)))]);
    }
    // Only recognized executable languages have these file-read semantics.
    // Quoted code in plain data/docs must not invent required source fixtures.
    // Literal file reads only; writing a fixture does not imply it exists yet.
    if(/\.(?:[cm]?[jt]sx?|java)$/.test(file)) for(let i=0;i<code.length;i++) {
        if(['readFile','readFileSync','open','openSync'].includes(at(i))&&at(i+1)==='('&&code[i+2]?.kind==='string') {
            const raw=at(i+2);if(TEXT.test(raw))resolve(raw,[raw,path.posix.normalize(path.posix.join(path.posix.dirname(file),raw))],true);
        }
        if(['join','resolve'].includes(at(i))&&at(i+1)==='('&&at(i+2)==='__dirname'&&at(i+3)===',') {
            const parts=[];let j=i+4;
            for(;code[j]?.kind==='string';j+=2){parts.push(at(j));if(at(j+1)===')')break;if(at(j+1)!==',')break;}
            if(at(j+1)===')'&&parts.length) {
                const target=path.posix.normalize(path.posix.join(path.posix.dirname(file),...parts));
                if(TEXT.test(target)) {
                    if(RUNTIME_RECORD.test(target))external.push({path:file,reference:parts.join('/'),target,reason:'RUNTIME_DATA_REFERENCE_NOT_SOURCE'});
                    else resolve(parts.join('/'),[target],true);
                }
            }
        }
        if(['getResourceAsStream','getResource'].includes(at(i))&&at(i+1)==='(') {
            const literal=code[i+2]?.kind==='string';
            if(!literal||at(i+3)!==')'||/[\\/]$/.test(at(i+2))) {
                external.push({path:file,reference:literal?at(i+2):at(i)+'(dynamic)',reason:literal?'DYNAMIC_RESOURCE_PREFIX_UNVERIFIED':'DYNAMIC_RESOURCE_REFERENCE_UNVERIFIED',coverage:'NOT_SUPPLIED',boundary:'Directory prefix or computed resource; no specific static fixture can be inferred.'});continue;
            }
            const raw=at(i+2).replace(/^\//,'');
            const moduleRoot=file.includes('/src/')?file.slice(0,file.indexOf('/src/')+1):'';
            const classRelative=!at(i+2).startsWith('/')&&(at(i-2)==='class'||(at(i-2)===')'&&at(i-3)==='('&&at(i-4)==='getClass'));
            const resource=classRelative?path.posix.join(javaPackage.replace(/\./g,'/'),raw):raw;
            resolve(at(i+2),[path.posix.join(moduleRoot,'src/test/resources',resource),path.posix.join(moduleRoot,'src/main/resources',resource),path.posix.join(path.posix.dirname(file),raw)],true,classRelative?'JAVA_CLASS_RELATIVE_RESOURCE':'JAVA_CLASSPATH_RESOURCE');
        }
        if(/\.java$/.test(file) && at(i)==='new'&&at(i+1)==='File'&&at(i+2)==='('&&code[i+3]?.kind!=='string')external.push({path:file,reference:'new File(dynamic)',reason:'DYNAMIC_FILESYSTEM_RESOURCE_UNVERIFIED',coverage:'NOT_SUPPLIED',boundary:'Runtime filesystem path; no deployment file acquired.'});
    }
    // Executable PowerShell dot-sourcing is runtime source, unlike Markdown
    // navigation. Do not resolve arbitrary Join-Path runtime/session outputs.
    if (/\.ps[m1]+$/i.test(file)) for (const m of text.matchAll(/^\s*\.\s*\(Join-Path\s+\$PSScriptRoot\s+['"]([^'"\r\n]+)['"]\s*\)/gmi)) {
        const target=path.posix.normalize(path.posix.join(path.posix.dirname(file),m[1].replace(/\\/g,'/')));
        if(denied(target))gaps.push({path:file,reference:m[1],reason:'UNSAFE_LOCAL_DEPENDENCY'});
        else resolve(m[1],[target]);
    }
    if (/\.md$/i.test(file)) for (const m of text.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
        if (/^(?:https?:|mailto:)/i.test(m[1])) continue;
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1]));
        external.push({path:file,reference:m[1],target,reason:'DOCUMENTATION_NAVIGATION_NOT_REQUIRED_SOURCE'});
    }
    return { paths:sort(found), fixtures:sort(fixtures), gaps, external };
}

async function prepare({ workspace, before, current, config:input, gate, evidence, basePrompt, endInstructions, snapshot, signal, changeProvenance = null, requiredPaths = [], testScopePaths = null }) {
    const config = options(input), root = fs.realpathSync(workspace);
    const start = await manifest(root, signal, config.paths);
    if (current && !same(current,start)) throw new Error('SOURCE_CHANGED_DURING_MATERIALS');
    const map = new Map(start.entries.map(e => [e.path,e]));
    // v3 did not hash proto files, but recorded size and timestamps. Preserve
    // unchanged historical attribution without labeling every contract changed.
    const comparisonBefore=before && before.version<4 ? {...before,entries:before.entries.map(e=>{
        if(e.reason!=='UNSUPPORTED_OR_BINARY_TYPE'||!/\.proto$/i.test(e.path))return e;
        const target=map.get(e.path);if(!target)return e;
        const stat=fs.statSync(safeFile(root,e.path));
        return e.metadata===`${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`?{...target}:e;
    })}:before;
    const changes = before ? compareManifests(comparisonBefore,start) : null;
    // Denied entries have metadata rather than secret digests. Changes are still visible.
    if (before) for (const e of start.entries) if (e.reason && JSON.stringify(before.entries.find(b=>b.path===e.path)) !== JSON.stringify(e) && !changes.modified.includes(e.path) && !changes.added.includes(e.path)) changes.modified.push(e.path);
    const changed = changes ? sort(new Set([...changes.added,...changes.modified,...changes.deleted])) : [];
    const selectionMode = !before ? (config.paths.length ? 'EXPLICIT_AUDIT' : 'FULL_SAFE_WORKSPACE_AUDIT') : changed.length ? 'DEV_BASELINE_CHANGES' : config.paths.length ? 'NO_DEV_DELTA_EXPLICIT_AUDIT' : 'NO_DEV_DELTA_FULL_SAFE_WORKSPACE_AUDIT';
    const roots = before && changed.length ? changed : config.paths.length ? config.paths : start.entries.filter(e=>!e.reason || (['LINK_NOT_ALLOWED','HASH_SIZE_LIMIT'].includes(e.reason) && TEXT.test(e.path))).map(e=>e.path);
    const retainedPaths = requiredPaths.map(relative);
    const requested = new Map([...roots,...config.paths].map(p=>[p, changed.includes(p)?'TASK_CHANGED':config.paths.includes(p)?'EXPLICIT':'AUDIT_SOURCE']));
    // Test relevance follows proven references through thin consumers. Failed
    // parsing and composition-root fanout never make every test relevant.
    // Supplemental context must not redefine task relevance around a generic
    // logger/helper and pull its unrelated consumers into the task.
    const relevanceRoots=testScopePaths?sort(new Set([...testScopePaths,...changed])):requiredPaths.length?sort(new Set([...requiredPaths,...changed])):sort(new Set([...roots,...config.paths]));
    const rootSet = new Set(relevanceRoots), dependencyCache = new Map();
    function reachesRoot(paths) {
        const queue=[...paths], visited=new Set();
        while(queue.length) {
            const file=queue.shift();
            if(rootSet.has(file))return true;
            if(visited.has(file))continue;
            visited.add(file);
            if(!dependencyCache.has(file)) {
                try {dependencyCache.set(file,dependencies(file,content(root,map.get(file),config),map).paths);}
                catch {dependencyCache.set(file,[]);}
            }
            // Reverse relevance follows only a thin consumer, not composition
            // roots that happen to import many subsystems. Direct context
            // of each selected source/test is packaged independently.
            const next=dependencyCache.get(file);
            if(next.length<=3)queue.push(...next);
        }
        return false;
    }
    const stems = relevanceRoots.filter(p=>!/(?:^|\/)(?:README|package)\./i.test(p)).map(p=>path.posix.basename(p).replace(/\.[^.]+$/,''));
    const testSelection = [];
    for (const e of start.entries) if (!e.reason && /(?:^|\/)(?:tests?|__tests__)\/|(?:[.-](?:test|spec)\.[^.]+$)|Test\.java$/i.test(e.path)) {
        if (requested.has(e.path)) continue;
        try {
            const text = content(root,e,config), deps = dependencies(e.path,text,map).paths;
            const named = stems.some(stem=>stem && path.posix.basename(e.path).replace(/(?:[.-](?:tests?|spec))?\.[^.]+$/,'').replace(/Test$/,'')===stem);
            const relevant = reachesRoot(deps) || named;
            testSelection.push({path:e.path,reason:relevant?'RESOLVED_ROOT_DEPENDENCY_OR_CONVENTIONAL_NAME':'NO_RESOLVED_ROOT_REFERENCE'});
            if(relevant) requested.set(e.path,'RELEVANT_TEST');
        } catch(error) {
            // An unreadable unrelated test is not an implicit dependency. The
            // classification is recorded; selected/changed tests remain required.
            testSelection.push({path:e.path,reason:'UNRESOLVED_UNSELECTED_TEST',detail:error.message});
        }
    }
    // Retained coverage is an output of the previous preparation, not a new
    // selection. Recompute automatic test roles/selection first so an unchanged
    // resume produces identical metadata and prompt bytes. Explicit supplements
    // still come from config.paths; retain any other earlier mandatory source.
    for (const file of retainedPaths) if (!requested.has(file)) requested.set(file,'AUDIT_SOURCE');
    const files = [], gaps = [], sources = [], externalReferences = [], requiredReferences = [], contextFrontier = [];
    const mandatoryPaths=sort(requested.keys());
    const depths=new Map(mandatoryPaths.map(p=>[p,0]));
    // FIFO ensures every task root/test is processed before its direct context.
    const queue=[...mandatoryPaths];
    const consumed = new Set();
    const generatedHeaders=new Map();
    while (consumed.size < requested.size) {
        const file = queue.shift();
        consumed.add(file);
        const e = map.get(file), item = {path:file, role:requested.get(file), contextDepth:depths.get(file), sha256:e?.sha256||null, beforeSha256:before?.entries.find(b=>b.path===file)?.sha256||null, size:e?.size??null, ranges:[]};
        files.push(item);
        try {
            if (!e) throw new Error('DELETED_OR_MISSING_FILE');
            if (files.length > 1024) throw new Error('PACKAGE_FILE_LIMIT');
            const text = content(root,e,config);
            const resolved = dependencies(file,text,map);
            const depth=depths.get(file);
            for (const dep of resolved.paths) {
                const fixture=resolved.fixtures.includes(dep);
                // Only proven protoc output with a unique safe canonical contract
                // may form this frontier. Changed, explicit and retained paths
                // were queued as mandatory before any context is traversed.
                if(!fixture && !requested.has(dep) && /\.java$/.test(dep)) {
                    const generated=map.get(dep);
                    if(generated?.sha256) {
                        if(!generatedHeaders.has(dep)) {
                            const fd=fs.openSync(safeFile(root,dep),'r'),prefix=Buffer.alloc(512);let length;
                            try{length=fs.readSync(fd,prefix,0,prefix.length,0);}finally{fs.closeSync(fd);}
                            generatedHeaders.set(dep,/^\/\/ Generated by the protocol buffer compiler\.\s+DO NOT EDIT!\r?\n\/\/ source: ([A-Za-z0-9_./-]+\.proto)\r?\n/.exec(prefix.subarray(0,length).toString('utf8')));
                        }
                        const header=generatedHeaders.get(dep);
                        if(header) {
                            const contracts=[...map.values()].filter(e=>e.sha256 && !e.reason && (e.path===header[1]||e.path.endsWith('/'+header[1])));
                            if(contracts.length===1) {
                                contextFrontier.push({from:file,to:dep,depth:depth+1,reason:'UNCHANGED_GENERATED_PROTOBUF_CONTEXT',coverage:'NOT_SUPPLIED_UNLESS_SELECTED',sha256:generated.sha256,size:generated.size,provenance:'Exact protoc header and unique workspace contract; reproducibility/build equivalence not executed or certified.',canonicalContract:{path:contracts[0].path,sha256:contracts[0].sha256,coverage:'NOT_SUPPLIED_UNLESS_SELECTED'},supplementPath:dep});continue;
                            }
                        }
                    }
                }
                if(depth < CONTEXT_DEPTH || fixture || requested.has(dep)) {
                    requiredReferences.push({from:file,to:dep,reason:fixture?'DIRECT_REQUIRED_FIXTURE':'DIRECT_LOCAL_DEPENDENCY',depth:depth+1});
                    if (!requested.has(dep)) {
                        requested.set(dep,fixture?'REQUIRED_FIXTURE':'DIRECT_CONTEXT');
                        depths.set(dep,depth+1); queue.push(dep);
                    }
                } else contextFrontier.push({from:file,to:dep,depth:depth+1,reason:'TRANSITIVE_CONTEXT_DEPTH_LIMIT',coverage:'NOT_SUPPLIED_UNLESS_SELECTED',supplementPath:dep});
            }
            if(depth < CONTEXT_DEPTH || requested.get(file)==='REQUIRED_FIXTURE') gaps.push(...resolved.gaps);
            else for(const gap of resolved.gaps) {
                if(gap.requiredFixture)gaps.push(gap);
                else contextFrontier.push({...gap,from:file,depth:depth+1,reason:'UNRESOLVED_DEEPER_CONTEXT',resolutionReason:gap.reason,coverage:'UNRESOLVED_NOT_CERTIFIED',action:'Select the required enclosing source path; unresolved direct task and required fixture references remain blocking.'});
            }
            externalReferences.push(...resolved.external.map(r=>({coverage:'NOT_SUPPLIED',...r})));
            const lines = text.split(/\r\n|\n|\r/);
            sources.push({path:file,sha256:e.sha256,lines,lineEndings:[...(text.match(/\r\n|\n|\r/g)||[]),'']});
            item.ranges = [{startLine:1,endLine:lines.length}]; item.status = 'SUPPLIED';
        } catch (error) {
            if (/SOURCE_CHANGED/.test(error.message)) throw error;
            item.status = 'OMITTED'; item.reason = error.message;
            gaps.push({path:file,reason:error.message});
        }
    }
    if (!files.some(f=>f.status==='SUPPLIED')) gaps.push({path:'.',reason:'NO_ACTUAL_SOURCE_SUPPLIED'});
    const final = await manifest(root,signal,config.paths);
    if (!same(start,final)) throw new Error('SOURCE_CHANGED_DURING_MATERIALS');
    const binding = {version:VERSION,workspaceKey:start.workspaceKey,snapshot,sourceIdentity:start.snapshot,configIdentity:hash(JSON.stringify(config)),
        gateIdentity:hash(JSON.stringify(gate)),evidenceDigest:hash(evidence),instructionsIdentity:hash(basePrompt + endInstructions),baselineIdentity:before?.snapshot||null,changeProvenanceIdentity:hash(JSON.stringify(changeProvenance))};
    const result = {version:VERSION,binding,changeProvenance,selectionMode,changedFiles:changed,renameCandidates:changes?.renameCandidates||[],files,gaps,externalReferences,requiredReferences,testSelection,contextFrontier,coverage:{mandatoryPaths,testScopePaths:relevanceRoots,contextDepth:CONTEXT_DEPTH,policy:'TASK_ROOTS_AND_RELEVANT_TESTS_PLUS_DIRECT_SEMANTIC_CONTEXT_REQUIRED_FIXTURES_AND_GENERATED_CONTRACT_FRONTIER',meaning:'Complete transport of declared task scope; unchanged generated contracts, deeper dependencies and runtime configuration may be NOT_SUPPLIED frontier. Whole-project semantics are not certified. Reviewer must request specific safe paths when necessary.'},complete:gaps.length===0,
        evidence:{artifact:gate.artifact,sha256:hash(evidence),chars:evidence.length,suppliedRange:{start:Math.max(0,evidence.length-16000),end:evidence.length},truncated:evidence.length>16000},
        exclusions:'Only JVM source log packages bypass log directory exclusion; no other excluded directory traversal. Explicit safe engineering Markdown only. Deployment env/logging configuration is never supplied as context. Documentation navigation is optional context, not executable dependency. UTF-8 source has full-file hashes and contiguous actual line ranges.',limits:{...config,maxFixedChars:fixedPromptBudget(config),maxRequiredFiles:1024,maxChunks:2048}};
    const evidenceData = '\nBEGIN_STUDIO_GATE_EVIDENCE_DATA\n' + JSON.stringify({artifact:gate.artifact,sha256:hash(evidence),command:gate.command,status:gate.status,snapshot:gate.snapshot,output:evidence.slice(-16000),truncated:evidence.length>16000}) + '\nEND_STUDIO_GATE_EVIDENCE_DATA\n';
    const packaged = packageSources(result,sources,basePrompt + evidenceData,endInstructions,config);
    return { manifest:result, sourceManifest:start, prompt:packaged[0]?.prompt || '', parts:packaged };

}

function persist(store, run, material) {
    const name = `review-materials-${material.manifest.id}.json`;
    atomicJson(store.file('runs',run.id,name),material);
    return {artifact:name,digest:hash(fs.readFileSync(store.file('runs',run.id,name))),id:material.manifest.id,binding:material.manifest.binding,complete:material.manifest.complete};
}
module.exports = { VERSION, LIMITS, options, relative, denied, safeContext, safeFile, manifest, same, gateMatches, content, sensitive, dependencies, prepare, persist };
