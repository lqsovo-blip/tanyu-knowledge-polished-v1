import base64, json
tok = open(r"C:\ProgramData\cloudflared\token", encoding="utf-8").read().strip()
print("token chars:", len(tok))
parts = tok.split(".")
for i, p in enumerate(parts):
    pad = "=" * ((4 - len(p) % 4) % 4)
    try:
        raw = base64.urlsafe_b64decode(p + pad)
        print(f"part {i} decoded len={len(raw)}")
        if i in (0, 1):
            try:
                print(json.loads(raw))
            except Exception as e:
                print("not json:", raw[:200])
    except Exception as e:
        print(f"part {i} error:", e)
