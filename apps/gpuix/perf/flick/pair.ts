// Capture-free, same-addon scheduling A/B. The bench owns bounded UI leases.
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
const out='/Users/mymac/projects/ade/previews/gpuix/perf/flick'
const scenarios=process.env.FLICK_PAIR_SCENARIOS?.split(',').filter(Boolean)??['thread-fling','sidebar-scroll','explorer-scroll','markdown-scroll','code-scroll','older-history','idle-thread']
const variants=process.env.FLICK_DEFAULT_PAIR==='1'?['0','default']:['0','1']
if(process.env.FLICK_PAIR_REVERSE==='1')variants.reverse()
for(const flag of variants){
 const label=(process.env.FLICK_PAIR_LABEL??'frame-pair')+'-'+flag
 const flags={...process.env,KOKO_INPUT_FRAME_DRAW:flag} as Record<string,string|undefined>
 if(flag==='default')delete flags.KOKO_INPUT_FRAME_DRAW
 const child=Bun.spawn(['bun','perf/bench/run.ts',...scenarios,'--runs','3','--label',label,'--keep-data'],{env:{...flags,KOKO_DATA_DIR:'/Users/mymac/projects/ade-gpuix-scratch/perf-flick-bench',KOKO_CLIENT_CONFIG_DIR:'/Users/mymac/projects/ade-gpuix-scratch/perf-flick-bench/client',KOKO_BENCH_PORT:'4339',KOKO_BENCH_EVIDENCE:out,KOKO_FULL_RATE:'1',KOKO_BENCH_LAYER_ZERO:'1',KOKO_BENCH_HISTORY_TURNS:'3000',KOKO_BENCH_COUNTERS:'1'},stdin:'inherit',stdout:'inherit',stderr:'inherit'})
 for(const signal of ['SIGTERM','SIGINT'] as const)process.once(signal,()=>child.kill(signal))
 const code=await child.exited;if(code)process.exit(code)
 mkdirSync(out,{recursive:true});writeFileSync(`${out}/${label}.json`,readFileSync(`${import.meta.dir}/../bench/results/${label}.json`))
}
