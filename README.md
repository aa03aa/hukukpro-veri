# hukukpro-veri

HukukPro hukuki hesaplama uygulamasının kullandığı resmi veriler. Uygulama bu depoyu GitHub Pages üzerinden okur.

- `data/` — veri setleri (TÜFE, Yİ-ÜFE, TCMB avans/reeskont, kanuni faiz, döviz kurları, kıdem tavanı, asgari ücret, gelir vergisi, harçlar, AAÜT, arabuluculuk, resmi tatiller, İcra ve İflas Kanunu)
- `data/manifest.json` — sürüm ve içerik özetleri; uygulama yeni sürümü buradan anlar
- `data/changelog.json` — her güncellemede neyin değiştiği (eski → yeni)
- `data/history/` — eski sürümler (geriye dönük denetim için)
- `scripts/update-data.mjs` — bağımlılıksız güncelleyici; `.github/workflows/guncelle.yml` günde 3 kez çalıştırır

Banka mevduat faizleri için depo ayarlarında `EVDS_API_KEY` adlı bir Actions secret tanımlanmalıdır (TCMB EVDS'den ücretsiz alınır).
