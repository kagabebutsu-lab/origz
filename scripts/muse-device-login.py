import json, os, sys, time, urllib.parse, urllib.request, pathlib
account=sys.argv[1]
auth_path=pathlib.Path.home()/".origz/accounts"/account/"config/muse/auth.json"
client_id="1031625952748946"
def post(path, fields):
    req=urllib.request.Request("https://auth.meta.com"+path, data=urllib.parse.urlencode(fields).encode(), headers={"Accept":"application/json","User-Agent":"muse-code/launcher-4"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        body=e.read()
        try: return e.code, json.loads(body or b"{}")
        except Exception: return e.code, {"raw":body.decode(errors="replace")[:200]}
status,data=post("/oidc/device/authorization/",{"client_id":client_id})
if status//100!=2: print("start failed",status,data); sys.exit(1)
print(data["verification_uri_complete"], flush=True)
print(data["user_code"], flush=True)
interval=int(data.get("interval",5)); deadline=time.time()+int(data.get("expires_in",600))
while time.time()<deadline:
    time.sleep(interval)
    status,tok=post("/oidc/device/token/",{"grant_type":"urn:ietf:params:oauth:grant-type:device_code","device_code":data["device_code"],"client_id":client_id})
    if status//100==2 and tok.get("access_token"):
        cred={"mechanism":"oauth","access_token":tok["access_token"]}
        for k in ("refresh_token","token_type","scope","id_token"):
            if tok.get(k): cred[k]=tok[k]
        if tok.get("expires_in"): cred["expires_at"]=int(time.time())+int(tok["expires_in"])
        auth_path.parent.mkdir(parents=True,exist_ok=True)
        tmp=auth_path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"schema_version":1,"providers":{"meta":cred}}))
        os.chmod(tmp,0o600); tmp.replace(auth_path); os.chmod(auth_path,0o600)
        print(f"SIGNED_IN {account} fields={sorted(cred)}",flush=True); sys.exit(0)
    err=tok.get("error")
    if err=="authorization_pending": continue
    if err=="slow_down": interval+=5; continue
    print("login failed",status,err or tok,flush=True); sys.exit(1)
print("expired"); sys.exit(1)
