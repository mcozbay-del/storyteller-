# Dataset'teki dosyaların geçici indirme bağlantılarını gizli bir notebook'a yazar.
# iPhone Safari, Kaggle'ın yönlendirmeli indirmesini engelliyor; uygulama bağlantıları buradan okur (js/kaggle.js).
# Kullanım: links.py <sahip/dataset> <notebook adı> <iş kimliği> [beklenen paket sayısı]
import sys, json, time
from kagglehub.clients import build_kaggle_client
from kagglesdk.kernels.types.kernels_api_service import ApiSaveKernelRequest
from kagglesdk.kernels.types.kernels_enums import KernelExecutionType
from kagglesdk.datasets.types.dataset_api_service import ApiDownloadDatasetRequest

def main(ref, slug, run, need, bitti):
    owner, data = ref.split("/")
    with build_kaggle_client() as c:
        def indir(ad):
            for d in range(6):
                try:
                    q = ApiDownloadDatasetRequest(); q.owner_slug = owner; q.dataset_slug = data; q.file_name = ad
                    r = c.datasets.dataset_api_client.download_dataset(q)
                    if r.status_code == 200 and "Signature=" in r.url: return r
                    hata = f"HTTP {r.status_code}"
                except Exception as e: hata = type(e).__name__ + " " + str(e)[:200]
                print(ad, "bekleniyor:", hata, flush=True); time.sleep(15)
            raise RuntimeError(f"{ad} için bağlantı alınamadı")
        # Yeni sürümün Kaggle'da işlenmesi biraz sürer
        son = time.time() + 300
        while True:
            index = json.loads(indir("index.json").content)
            if index["run"] == run and len(index["files"]) >= need and (index["done"] or not bitti): break
            if time.time() > son: raise RuntimeError("Dataset henüz güncellenmedi")
            time.sleep(15)
        links = {}
        for ad in index["files"]:
            r = indir(ad); links[ad] = r.url; r.close()
        veri = json.dumps({"run": run, "at": int(time.time() * 1000), "index": index, "links": links})
        q = ApiSaveKernelRequest(); q.slug = f"{owner}/{slug}"; q.new_title = slug; q.language = "python"; q.kernel_type = "notebook"
        q.is_private = True; q.enable_gpu = False; q.enable_internet = False; q.kernel_execution_type = KernelExecutionType.QUICK_SAVE
        q.text = json.dumps({"cells": [{"cell_type": "markdown", "metadata": {}, "source": veri}], "metadata": {"kernelspec": {"name": "python3", "display_name": "Python 3", "language": "python"}}, "nbformat": 4, "nbformat_minor": 4})
        for d in range(6):
            try:
                o = c.kernels.kernels_api_client.save_kernel(q)
                if not o.error: print("🔗", len(links), "bağlantı hazır", flush=True); return
                hata = o.error
            except Exception as e: hata = type(e).__name__ + " " + str(e)[:200]
            print("bağlantılar kaydedilemedi:", hata, flush=True); time.sleep(15)
        raise RuntimeError("Bağlantılar kaydedilemedi")

if __name__ == "__main__": main(sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]) if len(sys.argv) > 4 else 0, "--done" in sys.argv)
