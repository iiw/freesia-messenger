#!/usr/bin/env python3
"""wi.py list | eval EXPR | console [seconds]   (env WI_MATCH: part of the page URL)"""
import socket,struct,plistlib,json,sys,uuid,time,os,glob,subprocess
def sockpath():
    u=os.environ.get('WI_UDID')
    if u:
        o=subprocess.run(['xcrun','simctl','getenv',u,'RWI_LISTEN_SOCKET'],capture_output=True,text=True,env={**os.environ,'DEVELOPER_DIR':'/Applications/Xcode.app/Contents/Developer'}).stdout.strip()
        if o: return o
    o=subprocess.run("lsof -U 2>/dev/null | grep -m1 -o '/private.*webinspectord_sim.socket'",shell=True,capture_output=True,text=True).stdout.strip()
    return o
class WI:
    def __init__(s):
        s.s=socket.socket(socket.AF_UNIX); s.s.connect(sockpath()); s.s.settimeout(0.3)
        s.id=str(uuid.uuid4()); s.buf=b''; s.n=0; s.target=None; s.resp={}; s.log=[]
        s.apps={}; s.pages={}
        s.send('_rpc_reportIdentifier:',{})
        s.pump(1.0)
        for a in list(s.apps): s.send('_rpc_forwardGetListing:',{'WIRApplicationIdentifierKey':a})
        s.pump(1.0)
    def send(s,sel,arg):
        arg=dict(arg,WIRConnectionIdentifierKey=s.id)
        b=plistlib.dumps({'__selector':sel,'__argument':arg},fmt=plistlib.FMT_BINARY)
        s.s.sendall(struct.pack('>I',len(b))+b)
    def pump(s,t,until=None):
        end=time.time()+t
        while time.time()<end:
            if until and until(): return
            try:
                d=s.s.recv(1<<20)
                if not d: raise SystemExit('inspector closed')
                s.buf+=d
            except socket.timeout: continue
            while len(s.buf)>=4:
                n=struct.unpack('>I',s.buf[:4])[0]
                if len(s.buf)<4+n: break
                m=plistlib.loads(s.buf[4:4+n]); s.buf=s.buf[4+n:]; s.on(m)
    def on(s,m):
        sel,a=m['__selector'],m.get('__argument',{})
        if sel=='_rpc_reportConnectedApplicationList:': s.apps.update(a['WIRApplicationDictionaryKey'])
        elif sel=='_rpc_applicationConnected:': s.apps[a['WIRApplicationIdentifierKey']]=a
        elif sel=='_rpc_applicationSentListing:':
            for p in a['WIRListingKey'].values(): s.pages[(a['WIRApplicationIdentifierKey'],p['WIRPageIdentifierKey'])]=p
        elif sel=='_rpc_applicationSentData:': s.msg(json.loads(a['WIRMessageDataKey']))
    def msg(s,j):
        me=j.get('method')
        if me=='Target.targetCreated':
            ti=j['params']['targetInfo']
            if ti['type']=='page' and not ti.get('isProvisional'): s.target=ti['targetId']
        elif me=='Target.dispatchMessageFromTarget': s.inner(json.loads(j['params']['message']))
    def inner(s,j):
        if 'id' in j: s.resp[j['id']]=j
        elif j.get('method')=='Console.messageAdded':
            m=j['params']['message']; l=f"[{m['level']}] {m['text']} {m.get('url','')}:{m.get('line','')}"
            s.log.append(l)
            if s.live: print(time.strftime('%H:%M:%S'),l,flush=True)
    live=False
    def open(s):
        want=os.environ.get('WI_MATCH','localhost:9444')
        for _ in range(12):
            c=[(k,p) for k,p in s.pages.items() if want in p.get('WIRURLKey','') and p.get('WIRTypeKey')!='WIRTypeServiceWorker']
            if c: break
            for a in list(s.apps): s.send('_rpc_forwardGetListing:',{'WIRApplicationIdentifierKey':a})
            s.pump(0.7)
        if not c: raise SystemExit('no page; have '+str([(p.get('WIRTypeKey'),p.get('WIRURLKey')) for p in s.pages.values()]))
        (app,pg),p=c[int(os.environ.get('WI_N','0'))]; s.app,s.pg=app,pg; s.sender=str(uuid.uuid4())
        s.send('_rpc_forwardSocketSetup:',{'WIRApplicationIdentifierKey':app,'WIRPageIdentifierKey':pg,'WIRSenderKey':s.sender,'WIRAutomaticallyPause':False})
        s.pump(6,lambda:s.target)
        if not s.target: raise SystemExit('no target')
    def cmd(s,method,wait=15,**params):
        s.n+=1; i=s.n
        inner=json.dumps({'id':i,'method':method,'params':params})
        s.n+=1
        o={'id':s.n,'method':'Target.sendMessageToTarget','params':{'targetId':s.target,'message':inner}}
        s.send('_rpc_forwardSocketData:',{'WIRApplicationIdentifierKey':s.app,'WIRPageIdentifierKey':s.pg,'WIRSenderKey':s.sender,'WIRSocketDataKey':json.dumps(o).encode()})
        s.pump(wait,lambda:i in s.resp); return s.resp.get(i)
    def eval(s,e,wait=60):
        k='__wi'+uuid.uuid4().hex[:8]
        code="(async()=>{try{const r=await (async()=>("+e+"))();window."+k+"=JSON.stringify({r:r===undefined?null:r})}catch(x){window."+k+"=JSON.stringify({e:String(x&&x.stack||x)})}})();0"
        r=s.cmd('Runtime.evaluate',expression=code,returnByValue=True)
        if not r or 'error' in r or r['result'].get('wasThrown'): return r
        end=time.time()+wait
        while time.time()<end:
            r=s.cmd('Runtime.evaluate',expression='window.'+k+'||""',returnByValue=True)
            v=r['result']['result'].get('value')
            if v: s.cmd('Runtime.evaluate',expression='delete window.'+k); return json.loads(v)
            time.sleep(.1)
        return 'timeout'
if __name__=='__main__':
    w=WI(); c=sys.argv[1]
    if c=='list':
        for k,p in w.pages.items(): print(k,p.get('WIRTypeKey'),p.get('WIRURLKey'))
    elif c=='eval':
        w.open(); r=w.eval(sys.argv[2] if sys.argv[2]!='-' else sys.stdin.read())
        print(json.dumps(r['r'],ensure_ascii=False,indent=1) if isinstance(r,dict) and 'r' in r else r)
    elif c=='console':
        w.open(); w.live=True; w.cmd('Console.enable'); w.pump(float(sys.argv[2]) if len(sys.argv)>2 else 2)
