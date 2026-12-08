"""Existing board/list edge-scroll, drop/Escape and project drag verifiers."""
import os,pathlib,subprocess,signal,time,shutil
root=pathlib.Path(__file__).resolve().parents[4];app=root/'apps/gpuix'
data=pathlib.Path('/Users/mymac/projects/ade-gpuix-scratch/perf-scroll2/tasks')
out=pathlib.Path('/Users/mymac/projects/ade/previews/gpuix/perf/scroll2/tasks');out.mkdir(parents=True,exist_ok=True)
assert not (data/'daemon.port').exists(),'Refusing existing daemon'
while list(pathlib.Path('/tmp').glob('koko-gpuix-quiet.*')) or list(pathlib.Path('/tmp').glob('koko-gpuix-native-build.*')):time.sleep(1)
data.mkdir(parents=True,exist_ok=True);daemon=None;child=None

def stop(signum,frame):
 if child and child.poll() is None:child.terminate()
 raise KeyboardInterrupt()
signal.signal(signal.SIGTERM,stop);signal.signal(signal.SIGINT,stop)
try:
 daemon=subprocess.Popen(['/Applications/koko.app/Contents/MacOS/kokod','--data-dir',str(data),'--port','4331'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
 deadline=time.time()+30
 while not (data/'daemon.port').exists():
  if time.time()>deadline or daemon.poll() is not None:raise RuntimeError('Scratch daemon failed')
  time.sleep(.05)
 for theme,reduced in [('dark','0'),('light','1')]:
  case=out/(theme+'-'+reduced);case.mkdir(parents=True,exist_ok=True)
  env=dict(os.environ,KOKO_DATA_DIR=str(data),KOKO_CLIENT_CONFIG_DIR=str(data/'client'),KOKO_URL='',KOKO_TOKEN='',R8_DATA=str(data),R8_OUT=str(case),R7_LOCK_HELD='1',R7_LABEL='sparse',KOKO_APPEARANCE=theme,KOKO_REDUCED_MOTION=reduced,KOKO_FULL_RATE='1')
  child=subprocess.Popen(['bun','perf/scroll2/lease.ts','bun','src/tasks/round7b-check.ts'],cwd=app,env=env)
  if child.wait():raise RuntimeError('Task drag verifier failed '+theme)
finally:
 if child and child.poll() is None:child.terminate();child.wait(timeout=5)
 if daemon and daemon.poll() is None:daemon.terminate();daemon.wait(timeout=5)
 shutil.rmtree(data,ignore_errors=True)
