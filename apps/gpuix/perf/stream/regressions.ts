import {mkdirSync} from 'node:fs'
import {onExit} from '../bench/lifetime.ts'
const out='/Users/mymac/projects/ade/previews/gpuix/perf/stream/regressions'
mkdirSync(out,{recursive:true})
for(const args of [['src/transcript/reveal.verify.ts'],['src/transcript/stream9.verify.ts'],['src/transcript/split.verify.ts'],['src/transcript/collapse.verify.ts'],['src/transcript/verify-parity.ts','long'],['src/transcript/verify-parity.ts','prompt']]){
 const child=Bun.spawn(['bun',...args],{env:{...process.env,KOKO_DATA_DIR:'/Users/mymac/projects/ade-gpuix-scratch/perf-stream',KOKO_CLIENT_CONFIG_DIR:'/Users/mymac/projects/ade-gpuix-scratch/perf-stream/config',KOKO_URL:'',KOKO_TOKEN:'',KOKO_FULL_RATE:'1',KOKO_VERIFY_OUTPUT:out,KOKO_PARITY_OUT:out},stdout:'inherit',stderr:'inherit'})
 const remove=onExit(async()=>{child.kill('SIGTERM');await child.exited})
 const code=await child.exited;remove();if(code)throw Error(`${args.join(' ')} failed`)
}
