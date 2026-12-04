"""
Biblioteca de modelos 3D para las escenas stage3d (fase 1, docs/video3d/BIBLIOTECA.md).

Toda Objaverse 1.0 (~800 k modelos, 8,9 TB) se usa SIN descargarla: se guarda su catálogo (licencia, autor,
polígonos, tamaño y la descripción en inglés de Cap3D), filtrado a licencias aptas para cursos pagos (CC0 y
CC-BY), con un índice semántico. Cada modelo se baja solo la primera vez que un video lo pide y se convierte al
estilo del motor (colores planos, pocos polígonos, base en y=0, tamaño 1).

Funciones (app `videogen-assets`, volumen `videogen-assets`):
  - build_index(): una vez. Descarga el catálogo, filtra y calcula el índice (GPU T4, unos minutos).
  - Library.search(queries, k): candidatos por consulta en inglés (endpoint web `search`, con token de Modal).
  - prepare(uid): baja el GLB de Hugging Face y lo convierte a "malla S3D" (JSON) (endpoint web `prepare`).

Uso local:
  modal run assets_library.py::build            # construye el índice
  modal run assets_library.py::try_search --q "blood pressure monitor"
  modal deploy assets_library.py
"""
import base64
import gzip
import json
import os
import time

import modal

app = modal.App("videogen-assets")
vol = modal.Volume.from_name("videogen-assets", create_if_missing=True)
ROOT = "/data"
IDX = f"{ROOT}/objaverse"
EMBED_MODEL = "BAAI/bge-small-en-v1.5"
OK_LICENSES = {"by": "CC-BY 4.0", "cc0": "CC0 1.0"}
MAX_GLB_BYTES = 40_000_000
MAX_FACES = 400_000
TARGET_FACES = 6000

image = (
    modal.Image.debian_slim(python_version="3.11")
    .pip_install(
        "huggingface_hub==0.26.2", "numpy==2.1.3", "pandas==2.2.3", "pyarrow==18.0.0",
        "sentence-transformers==3.3.1", "torch==2.5.1", "trimesh==4.5.3", "fast-simplification==0.1.9",
        "pillow==11.0.0", "scipy==1.14.1", "fastapi[standard]==0.115.5",
    )
    .env({"HF_HUB_DOWNLOAD_TIMEOUT": "60", "HF_HUB_ETAG_TIMEOUT": "30"})
)


def _texts(df):
    return (df["name"].fillna("") + ". " + df["caption"].fillna("") + " " + df["tags"].fillna("")).str.slice(0, 512)


@app.function(image=image, volumes={ROOT: vol}, gpu="T4", cpu=4.0, memory=16384, timeout=3600)
def build_index():
    import numpy as np
    import pandas as pd
    from huggingface_hub import hf_hub_download
    from sentence_transformers import SentenceTransformer

    os.makedirs(IDX, exist_ok=True)
    t0 = time.time()
    rows = []
    for a in range(160):
        shard = f"metadata/{a // 1000:03d}-{a:03d}.json.gz"
        p = hf_hub_download("allenai/objaverse", shard, repo_type="dataset", cache_dir="/tmp/hf")
        for uid, m in json.load(gzip.open(p)).items():
            lic = m.get("license")
            if lic not in OK_LICENSES or str(m.get("isAgeRestricted")) == "True":
                continue
            try:
                arch = m.get("archives") or {}
                arch = arch if isinstance(arch, dict) else eval(arch)  # noqa: S307 (datos de Objaverse, no del usuario)
                size = int((arch.get("glb") or {}).get("size") or 0)
                faces = int(m.get("faceCount") or 0)
            except Exception:  # noqa: BLE001
                size, faces = 0, 0
            if size > MAX_GLB_BYTES or faces > MAX_FACES:
                continue
            user = m.get("user") or {}
            user = user if isinstance(user, dict) else eval(user)  # noqa: S307
            tags = m.get("tags") or []
            tags = tags if isinstance(tags, list) else eval(tags)  # noqa: S307
            rows.append({
                "uid": uid, "name": (m.get("name") or "")[:120], "license": lic,
                "author": user.get("displayName") or user.get("username") or "",
                "url": m.get("viewerUrl") or f"https://sketchfab.com/3d-models/{uid}",
                "faces": faces, "bytes": size,
                "tags": " ".join(t.get("name", "") for t in tags if isinstance(t, dict))[:200],
            })
        if a % 20 == 0:
            print(f"catálogo {a + 1}/160: {len(rows)} aptos ({time.time() - t0:.0f} s)", flush=True)
    df = pd.DataFrame(rows)
    paths = json.load(gzip.open(hf_hub_download("allenai/objaverse", "object-paths.json.gz", repo_type="dataset", cache_dir="/tmp/hf")))
    df["path"] = df["uid"].map(paths)
    df = df[df["path"].notna()]
    cap = pd.read_csv(hf_hub_download("tiange/Cap3D", "Cap3D_automated_Objaverse_full.csv", repo_type="dataset", cache_dir="/tmp/hf"),
                      header=None, names=["uid", "caption"])
    df = df.merge(cap, on="uid", how="left").reset_index(drop=True)
    print(f"aptos: {len(df)} (con descripción: {df['caption'].notna().sum()})", flush=True)

    model = SentenceTransformer(EMBED_MODEL, device="cuda")
    emb = model.encode(_texts(df).tolist(), batch_size=512, normalize_embeddings=True, show_progress_bar=False,
                       convert_to_numpy=True).astype("float16")
    df.to_parquet(f"{IDX}/catalog.parquet")
    np.save(f"{IDX}/emb.npy", emb)
    json.dump({"rows": int(len(df)), "model": EMBED_MODEL, "built": time.strftime("%Y-%m-%d %H:%M:%S"),
               "licenses": df["license"].value_counts().to_dict(), "seconds": round(time.time() - t0)},
              open(f"{IDX}/info.json", "w"))
    vol.commit()
    return json.load(open(f"{IDX}/info.json"))


@app.cls(image=image, volumes={ROOT: vol}, cpu=2.0, memory=4096, scaledown_window=300, timeout=120)
class Library:
    @modal.enter()
    def load(self):
        import numpy as np
        import pandas as pd
        from sentence_transformers import SentenceTransformer

        self.df = pd.read_parquet(f"{IDX}/catalog.parquet")
        self.emb = np.load(f"{IDX}/emb.npy").astype("float32")
        self.model = SentenceTransformer(EMBED_MODEL, device="cpu")

    @modal.method()
    def search(self, queries: list, k: int = 8) -> list:
        import numpy as np

        q = self.model.encode([f"Represent this sentence for searching relevant passages: {x}" for x in queries],
                              normalize_embeddings=True, convert_to_numpy=True)
        out = []
        for i in range(len(queries)):
            s = self.emb @ q[i]
            top = np.argpartition(-s, k)[:k]
            top = top[np.argsort(-s[top])]
            out.append([{**{c: (None if (isinstance(v, float) and v != v) else v) for c, v in self.df.iloc[j].to_dict().items()},
                         "score": round(float(s[j]), 4)} for j in top])
        return out


# ─── Conversión al estilo del motor ──────────────────────────────────────────

def _flat_color(geom):
    """Color plano de una malla: el de su material (factor base o promedio de la textura) o sus colores de vértice."""
    import numpy as np

    vis = geom.visual
    try:
        if getattr(vis, "kind", None) == "vertex" and len(vis.vertex_colors):
            return np.asarray(vis.vertex_colors)[:, :3].mean(axis=0)
        mat = getattr(vis, "material", None)
        if mat is not None:
            img = getattr(mat, "baseColorTexture", None) or getattr(mat, "image", None)
            fac = getattr(mat, "baseColorFactor", None)
            base = np.array(fac[:3], dtype=float) if fac is not None else np.array([255.0, 255.0, 255.0])
            if base.max() <= 1.0:
                base = base * 255
            if img is not None:
                # Color dominante (no el promedio, que apaga los colores: un extintor rojo salía marrón)
                px = np.asarray(img.convert("RGB").resize((32, 32))).reshape(-1, 3).astype(float)
                c = px[np.linspace(0, len(px) - 1, 4).astype(int)].copy()
                for _ in range(6):
                    lab = np.argmin(((px[:, None, :] - c[None]) ** 2).sum(-1), axis=1)
                    for j in range(len(c)):
                        if (lab == j).any():
                            c[j] = px[lab == j].mean(axis=0)
                dom = c[np.bincount(lab, minlength=len(c)).argmax()]
                return dom * (base / 255.0)
            return base
    except Exception:  # noqa: BLE001
        pass
    return np.array([180.0, 180.0, 180.0])


def to_s3d_mesh(glb_bytes: bytes, target_faces: int = TARGET_FACES) -> dict:
    """GLB → {"groups": [{"c": "#rrggbb", "p": b64 float32[], "i": b64 uint32[]}], "size": [x, y, z], "faces": n}.
    Base en y=0, centrado en x/z, la mayor medida = 1. Colores agrupados (máx. 8) para pocas llamadas de dibujo."""
    import io

    import fast_simplification
    import numpy as np
    import trimesh

    scene = trimesh.load(io.BytesIO(glb_bytes), file_type="glb", force="scene")
    parts = []
    for node in scene.graph.nodes_geometry:
        tf, gname = scene.graph[node]
        g = scene.geometry.get(gname)
        if not isinstance(g, trimesh.Trimesh) or not len(g.faces):
            continue
        m = g.copy()
        m.apply_transform(tf)
        parts.append((m, _flat_color(g)))
    if not parts:
        raise ValueError("el modelo no tiene mallas")
    # Agrupar colores parecidos (máx. 8 grupos)
    cols = np.array([c for _, c in parts])
    k = min(8, len(parts))
    centers = cols[np.linspace(0, len(cols) - 1, k).astype(int)].copy()
    for _ in range(8):
        lab = np.argmin(((cols[:, None, :] - centers[None]) ** 2).sum(-1), axis=1)
        for j in range(k):
            if (lab == j).any():
                centers[j] = cols[lab == j].mean(axis=0)
    total = sum(len(m.faces) for m, _ in parts)
    keep = min(1.0, target_faces / max(1, total))
    groups = {}
    for (m, _), j in zip(parts, lab):
        v, f = np.asarray(m.vertices, dtype=np.float32), np.asarray(m.faces, dtype=np.int64)
        if keep < 0.98 and len(f) > 40:
            try:
                v, f = fast_simplification.simplify(v, f, target_reduction=1 - keep)
            except Exception:  # noqa: BLE001
                pass
        gv, gf = groups.setdefault(int(j), ([], []))
        off = sum(len(x) for x in gv)
        gv.append(np.asarray(v, dtype=np.float32))
        gf.append(np.asarray(f, dtype=np.int64) + off)
    allv = np.concatenate([np.concatenate(gv) for gv, _ in groups.values()])
    lo, hi = allv.min(axis=0), allv.max(axis=0)
    size = hi - lo
    scale = 1.0 / float(max(size.max(), 1e-9))
    shift = np.array([-(lo[0] + hi[0]) / 2, -lo[1], -(lo[2] + hi[2]) / 2], dtype=np.float32)
    out, faces = [], 0
    for j, (gv, gf) in groups.items():
        v = (np.concatenate(gv) + shift) * scale
        f = np.concatenate(gf).astype(np.uint32)
        faces += len(f)
        c = np.clip(centers[j], 0, 255).astype(int)
        out.append({"c": "#%02x%02x%02x" % tuple(c), "p": base64.b64encode(v.astype(np.float32).tobytes()).decode(),
                    "i": base64.b64encode(f.tobytes()).decode()})
    return {"groups": out, "size": [round(float(x * scale), 4) for x in size], "faces": int(faces)}


@app.function(image=image, volumes={ROOT: vol}, cpu=2.0, memory=4096, timeout=180, max_containers=10)
def prepare(uid: str, path: str) -> dict:
    """Baja el GLB de Objaverse (Hugging Face) y lo devuelve como malla S3D."""
    from huggingface_hub import hf_hub_download

    t0 = time.time()
    # La CDN de Hugging Face a veces tarda en responder: hasta 3 intentos (y 60 s de lectura, ver la imagen)
    for attempt in range(3):
        try:
            p = hf_hub_download("allenai/objaverse", path, repo_type="dataset", cache_dir="/tmp/hf")
            break
        except Exception:  # noqa: BLE001
            if attempt == 2:
                raise
            time.sleep(2 + 3 * attempt)
    mesh = to_s3d_mesh(open(p, "rb").read())
    mesh["uid"] = uid
    mesh["seconds"] = round(time.time() - t0, 2)
    return mesh


# ─── Anatomía curada: BodyParts3D (CC BY 4.0, DBCLS) ─────────────────────────
# Crédito obligatorio: "BodyParts3D, © The Database Center for Life Science licensed under CC Attribution 4.0
# International". Modelos por concepto (árbol PART-OF): cada concepto (corazón, aorta, riñón izquierdo…) es la
# unión de sus elementos; cada elemento conserva su nombre (sirve para resaltar o separar partes).

BP3D = f"{ROOT}/bodyparts3d"
BP3D_URL = "https://dbarchive.biosciencedbc.jp/data/bodyparts3d/LATEST"
BP3D_CREDIT = "BodyParts3D, © The Database Center for Life Science licensed under CC Attribution 4.0 International"
ANATOMY_COLORS = [  # (palabras del nombre en inglés, color)
    (("artery", "aorta", "arterial", "trunk of"), "#DC2626"),
    (("vein", "vena", "venous", "sinus"), "#2563EB"),
    (("nerve", "spinal cord", "plexus", "ganglion"), "#EAB308"),
    (("bone", "vertebra", "rib", "skull", "femur", "humerus", "tibia", "fibula", "radius", "ulna", "pelvis",
      "sternum", "clavicle", "scapula", "patella", "phalanx", "carpal", "tarsal", "metacarpal", "metatarsal",
      "mandible", "maxilla", "sacrum", "coccyx", "cartilage", "tooth", "teeth"), "#F5F0E1"),
    (("muscle", "tendon", "ligament", "diaphragm"), "#B4534B"),
    (("brain", "cerebr", "cerebell", "gyrus", "lobe of", "thalamus", "pons", "medulla"), "#F2B8C6"),
    (("lung", "bronch", "trachea", "lobe"), "#F9A8B8"),
    (("liver", "hepat"), "#8B3A3A"),
    (("kidney", "renal", "ureter", "bladder"), "#B45F4D"),
    (("heart", "ventricle", "atrium", "valve", "cardiac", "myocard"), "#C2413A"),
    (("stomach", "intestin", "colon", "esophag", "duoden", "jejun", "ileum", "rectum", "cecum", "appendix"), "#E8A0A0"),
    (("eye", "retina", "lens", "cornea"), "#F8FAFC"),
    (("skin",), "#E9B89A"),
]


def _anatomy_color(name: str) -> str:
    n = name.lower()
    for words, c in ANATOMY_COLORS:
        if any(w in n for w in words):
            return c
    return "#E7A79C"


@app.function(image=image, volumes={ROOT: vol}, gpu="T4", cpu=2.0, memory=8192, timeout=1800)
def build_anatomy():
    import io
    import urllib.request
    import zipfile

    import numpy as np
    from sentence_transformers import SentenceTransformer

    os.makedirs(f"{BP3D}/obj", exist_ok=True)
    get = lambda f: urllib.request.urlopen(f"{BP3D_URL}/{f}", timeout=300).read()  # noqa: E731
    z = zipfile.ZipFile(io.BytesIO(get("partof_BP3D_4.0_obj_99.zip")))
    n = 0
    for info in z.infolist():
        if info.filename.lower().endswith(".obj"):
            open(f"{BP3D}/obj/{os.path.basename(info.filename)}", "wb").write(z.read(info))
            n += 1
    names = {}
    for line in get("partof_parts_list_e.txt").decode().splitlines()[1:]:
        cols = line.split("\t")
        if len(cols) >= 3:
            names[cols[0]] = cols[2].strip()
    elements = {}
    for line in get("partof_element_parts.txt").decode().splitlines()[1:]:
        cols = line.split("\t")
        if len(cols) >= 3:
            elements.setdefault(cols[0], []).append(cols[2].strip())
    concepts = [{"id": k, "name": names.get(k, ""), "elements": sorted(set(v))} for k, v in elements.items() if names.get(k)]
    concepts = [c for c in concepts if all(os.path.exists(f"{BP3D}/obj/{e}.obj") for e in c["elements"])]
    # Nombre de cada elemento: el concepto más específico que lo contiene
    elem_name = {}
    for c in sorted(concepts, key=lambda c: -len(c["elements"])):
        for e in c["elements"]:
            elem_name[e] = c["name"]
    model = SentenceTransformer(EMBED_MODEL, device="cuda")
    emb = model.encode([c["name"] for c in concepts], normalize_embeddings=True, convert_to_numpy=True).astype("float32")
    json.dump({"concepts": concepts, "element_names": elem_name}, open(f"{BP3D}/concepts.json", "w"))
    np.save(f"{BP3D}/emb.npy", emb)
    vol.commit()
    return {"obj_files": n, "concepts": len(concepts)}


@app.cls(image=image, volumes={ROOT: vol}, cpu=2.0, memory=4096, scaledown_window=300, timeout=180)
class Anatomy:
    @modal.enter()
    def load(self):
        import numpy as np
        from sentence_transformers import SentenceTransformer

        d = json.load(open(f"{BP3D}/concepts.json"))
        self.concepts, self.elem_name = d["concepts"], d["element_names"]
        self.emb = np.load(f"{BP3D}/emb.npy")
        self.model = SentenceTransformer(EMBED_MODEL, device="cpu")

    @modal.method()
    def search(self, queries: list, k: int = 5) -> list:
        import numpy as np

        q = self.model.encode([f"Represent this sentence for searching relevant passages: {x}" for x in queries],
                              normalize_embeddings=True, convert_to_numpy=True)
        out = []
        for i in range(len(queries)):
            s = self.emb @ q[i]
            top = np.argsort(-s)[:k]
            out.append([{"id": self.concepts[j]["id"], "name": self.concepts[j]["name"],
                         "elements": len(self.concepts[j]["elements"]), "score": round(float(s[j]), 4)} for j in top])
        return out

    @modal.method()
    def mesh(self, concept_id: str, target_faces: int = 14000) -> dict:
        """Malla S3D del concepto: un grupo por elemento (con su nombre y color anatómico), base en y=0, alto 1."""
        import fast_simplification
        import numpy as np
        import trimesh

        c = next(x for x in self.concepts if x["id"] == concept_id)
        parts = []
        for e in c["elements"]:
            m = trimesh.load(f"{BP3D}/obj/{e}.obj", force="mesh", process=False)
            if len(m.faces):
                parts.append((self.elem_name.get(e, c["name"]), np.asarray(m.vertices, dtype=np.float32), np.asarray(m.faces, dtype=np.int64)))
        total = sum(len(f) for _, _, f in parts)
        keep = min(1.0, target_faces / max(1, total))
        simp = []
        for name, v, f in parts:
            if keep < 0.98 and len(f) > 60:
                try:
                    v, f = fast_simplification.simplify(v, f, target_reduction=1 - keep)
                except Exception:  # noqa: BLE001
                    pass
            simp.append((name, np.asarray(v, dtype=np.float32), np.asarray(f, dtype=np.int64)))
        allv = np.concatenate([v for _, v, _ in simp])
        # BodyParts3D usa Z hacia arriba (mm): se pasa a Y hacia arriba y se normaliza al alto 1 (cuerpo de pie)
        rot = lambda v: np.stack([v[:, 0], v[:, 2], -v[:, 1]], axis=1)  # noqa: E731
        allv = rot(allv)
        lo, hi = allv.min(axis=0), allv.max(axis=0)
        size = hi - lo
        scale = 1.0 / float(max(size.max(), 1e-9))
        shift = np.array([-(lo[0] + hi[0]) / 2, -lo[1], -(lo[2] + hi[2]) / 2], dtype=np.float32)
        groups = []
        for name, v, f in simp:
            vv = (rot(v) + shift) * scale
            groups.append({"c": _anatomy_color(name), "n": name,
                           "p": base64.b64encode(vv.astype(np.float32).tobytes()).decode(),
                           "i": base64.b64encode(f.astype(np.uint32).tobytes()).decode()})
        return {"groups": groups, "size": [round(float(x * scale), 4) for x in size],
                "faces": int(sum(len(f) for _, _, f in simp)), "name": c["name"], "credit": BP3D_CREDIT}


# ─── Endpoints web (con token de Modal, como el dibujo 3D) ───────────────────

web_image = modal.Image.debian_slim(python_version="3.11").pip_install("fastapi[standard]==0.115.5")


@app.function(image=web_image, timeout=120)
@modal.fastapi_endpoint(method="POST", requires_proxy_auth=True)
def search(body: dict):
    queries = [str(q)[:200] for q in (body.get("queries") or [])][:12]
    k = max(1, min(int(body.get("k") or 8), 20))
    return {"results": Library().search.remote(queries, k) if queries else []}


@app.function(image=web_image, timeout=200)
@modal.fastapi_endpoint(method="POST", requires_proxy_auth=True)
def prepare_model(body: dict):
    return prepare.remote(str(body["uid"]), str(body["path"]))


@app.function(image=web_image, timeout=120)
@modal.fastapi_endpoint(method="POST", requires_proxy_auth=True)
def anatomy_search(body: dict):
    queries = [str(q)[:200] for q in (body.get("queries") or [])][:12]
    return {"results": Anatomy().search.remote(queries, int(body.get("k") or 5)) if queries else []}


@app.function(image=web_image, timeout=200)
@modal.fastapi_endpoint(method="POST", requires_proxy_auth=True)
def anatomy_mesh(body: dict):
    return Anatomy().mesh.remote(str(body["id"]))


@app.local_entrypoint()
def anatomy():
    print(json.dumps(build_anatomy.remote()))


@app.local_entrypoint()
def try_anatomy(q: str = "human heart"):
    for query, cands in zip(q.split("|"), Anatomy().search.remote([x.strip() for x in q.split("|")], 5)):
        print(f"\n== {query}")
        for c in cands:
            print(f"  {c['score']:.3f} {c['id']:10} {c['name'][:50]:52} {c['elements']} elementos")
    top = Anatomy().search.remote([q.split("|")[0]], 1)[0][0]
    m = Anatomy().mesh.remote(top["id"])
    print("malla:", m["name"], m["faces"], "caras,", len(m["groups"]), "partes:", sorted({g["n"] for g in m["groups"]})[:12])


@app.local_entrypoint()
def dump(q: str = "human heart", out: str = "mesh.json", anatomy: bool = True):
    """Guarda la malla S3D del mejor resultado (para pruebas locales del motor)."""
    if anatomy:
        top = Anatomy().search.remote([q], 1)[0][0]
        m = Anatomy().mesh.remote(top["id"])
    else:
        top = Library().search.remote([q], 1)[0][0]
        m = prepare.remote(top["uid"], top["path"])
    open(out, "w").write(json.dumps(m))
    print("guardado", out, m.get("name", top.get("name")), m["faces"], "caras")


@app.local_entrypoint()
def build():
    print(json.dumps(build_index.remote(), indent=1))


@app.local_entrypoint()
def try_search(q: str = "blood pressure monitor", k: int = 6, convert: bool = False):
    res = Library().search.remote([x.strip() for x in q.split("|")], k)
    for query, cands in zip(q.split("|"), res):
        print(f"\n== {query}")
        for c in cands:
            print(f"  {c['score']:.3f} {c['name'][:40]!r:44} {c['license']:3} {c['faces']:>7} caras  {str(c.get('caption'))[:90]}")
    if convert and res and res[0]:
        m = prepare.remote(res[0][0]["uid"], res[0][0]["path"])
        print("convertido:", m["faces"], "caras,", len(m["groups"]), "colores,", m["seconds"], "s")
