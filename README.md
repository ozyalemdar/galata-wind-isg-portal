# Galata Wind İSG Portalı — Cloudflare pilot kurulumu

> **Komut satırı kullanmadan, yalnızca Cloudflare panosundan kurmak için `KURULUM-PANEL.md` dosyasını izleyin.** Bu README, `wrangler` ile proje olarak kurulum içindir.

Bu paket portalı Cloudflare üzerinde, kurumsal Microsoft hesabıyla (Entra ID) girişli ve ortak veritabanlı olarak çalıştırır.

| Bileşen | Cloudflare ürünü | Görevi |
|---|---|---|
| Arayüz | Workers Static Assets (`public/index.html`) | Portal ekranları |
| API | Worker (`src/index.js`) | Kimlik doğrulama, rol bazlı yetki, veri |
| Veritabanı | D1 (`isg-portal-pilot`) | Kayıtlar, kayıt geçmişi, e-posta kuyruğu |
| Giriş | Zero Trust Access + Entra ID | Tek oturum açma (SSO), MFA |

Yetkiler sunucuda uygulanır: çalışan yalnızca kendi kayıtlarını görür ve yalnızca bildirim açabilir; yönetici kendi ekibinin kayıtlarını görür ve DÖF ilerlemesini günceller; yönetim işlemleri yalnızca İSG rolündedir. Kayıt geçmişi (audit log) sunucuda, kullanıcının gerçek kimliğiyle yazılır.

---

## 0. Ön koşullar

- Cloudflare hesabı ve Cloudflare'de yönetilen bir alan adı (ör. `galatawind.com.tr` ya da pilot için ayrı bir alan adı)
- Microsoft Entra ID'de uygulama kaydı oluşturma yetkisi olan bir yönetici
- Bilgisayarda Node.js 20 veya üzeri

```bash
cd galata-wind-isg-pilot
npm install
npx wrangler login
```

## 1. Veritabanını oluşturun

```bash
npx wrangler d1 create isg-portal-pilot --location=weur
```

Çıktıdaki `database_id` değerini `wrangler.jsonc` içindeki `D1_DATABASE_ID` yerine yazın. Ardından şemayı ve başlangıç tanımlarını (6 saha, ekipler) yükleyin:

```bash
npm run db:schema
npm run db:seed
```

## 2. Entra ID'yi Cloudflare Zero Trust'a bağlayın

1. Zero Trust panosunda takım adınızı belirleyin (ör. `galatawind` → `galatawind.cloudflareaccess.com`).
2. Entra yönetim merkezinde **Applications → App registrations → New registration**: ad "Cloudflare Access", yönlendirme adresi (Web): `https://<takım-adı>.cloudflareaccess.com/cdn-cgi/access/callback`
3. **Certificates & secrets** altında bir istemci sırrı (client secret) oluşturun.
4. **API permissions**: `email`, `openid`, `profile`, `offline_access`, `User.Read`, `Directory.Read.All`, `GroupMember.Read.All` → **Grant admin consent**.
5. Zero Trust → **Settings → Authentication → Login methods → Add new → Azure AD**: Application (client) ID, Client secret, Directory (tenant) ID girin, **Support groups**'u açın, **Test** ile doğrulayın.

> UPN ile e-posta adresi farklıysa, Cloudflare'deki **Email claim** alanına `email` ya da `preferred_username` girin. Portal, kullanıcıyı bu e-posta ile eşleştirir.

## 3. Access uygulamasını oluşturun

Zero Trust → **Access → Applications → Add an application → Self-hosted**

| Ayar | Pilot değeri |
|---|---|
| Uygulama adı | Galata Wind İSG Portalı |
| Alan adı | `isg.<alan-adınız>` (tüm yollar) |
| Oturum süresi | 24 saat |
| Kimlik sağlayıcı | Yalnızca Azure AD (tek seçenek olduğunda giriş ekranı otomatik atlanır) |
| Politika | **Allow**: Entra grubu `ISG-Portal-Pilot` üyeleri (grup yoksa: e-postası `@<alan-adınız>` ile bitenler) |
| Ek kural (önerilen) | Entra koşullu erişimde MFA zorunlu |

Kaydettikten sonra uygulamanın **Overview** sekmesindeki **Application Audience (AUD) Tag** değerini kopyalayın.

## 4. Yapılandırmayı doldurun ve yayınlayın

`wrangler.jsonc` içinde:

| Alan | Değer |
|---|---|
| `routes[0].pattern` | `isg.<alan-adınız>` |
| `database_id` | 1. adımdaki değer |
| `TEAM_DOMAIN` | `<takım-adı>.cloudflareaccess.com` |
| `POLICY_AUD` | 3. adımdaki AUD değeri |
| `ADMIN_EMAILS` | İlk İSG yöneticisinin Entra e-postası (birden fazlaysa virgülle) |

```bash
npm run deploy
```

Özel alan adı bağlandığında `workers_dev`'i `false` yapıp `routes` bloğunu açın; böylece portala yalnızca Access korumalı alan adından erişilir. Pilot aşamasında (henüz özel alan adı yokken) `workers_dev: true` kalır ve adrese `*.workers.dev` üzerinden erişilir — bu durumda Access koruması yine geçerlidir, yalnızca alan adı geçicidir.

### Otomatik deploy (GitHub Actions)

`main` dalına push edildiğinde `.github/workflows/deploy.yml` otomatik olarak `python build.py` çalıştırıp `wrangler deploy` ile canlıya alır. Bunun çalışması için GitHub deposunun **Settings → Secrets and variables → Actions** bölümüne şu secret'lar eklenmelidir:

| Secret | Değer |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Cloudflare panosu → My Profile → API Tokens; en az bu Worker'ı ve D1'i düzenleme izni olan bir token |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare panosu → sağ altta görünen hesap kimliği |

`wrangler.jsonc` içindeki `vars` ve `d1_databases.database_id` alanları gerçek değerlerle doldurulmadan bu workflow'u tetiklemeyin; yanlış/boş değerlerle deploy, canlı Worker'ın ayarlarını (bağlantılar, değişkenler) mevcut panodan girilmiş değerlerin üzerine yazabilir.

## 5. İlk giriş ve kullanıcılar

1. `ADMIN_EMAILS` içindeki hesapla `https://isg.<alan-adınız>` adresine girin. Bu hesap geçici İSG yetkisiyle açılır.
2. **Yönetim Paneli → Kullanıcılar → Kullanıcı ekle** ile önce kendinizi, sonra pilot kullanıcıları ekleyin. **E-posta alanı Entra'daki adresle birebir aynı olmalı.**
3. Rolü, ekibi ve sahayı doğru seçin. Listede olmayan biri Access'ten geçse bile portalda "Erişiminiz henüz tanımlı değil" ekranını görür.
4. Kendinizi ekledikten sonra `ADMIN_EMAILS` değerini boşaltıp yeniden yayınlamanız önerilir.

## 6. Pilot kabul testleri

| # | Test | Beklenen |
|---|---|---|
| 1 | Access dışından (gizli pencere) adrese git | Microsoft giriş ekranı |
| 2 | Listede olmayan kurum hesabıyla gir | "Erişiminiz henüz tanımlı değil" |
| 3 | Çalışan hesabıyla ramak kala bildir | Numara sunucuda atanır (RK-2026-000X), yalnızca kendi kaydını görür |
| 4 | Aynı bildirimi yönetici hesabında aç | Ekip kaydı görünür, anonimse bildiren "Gizli" |
| 5 | Çalışan hesabıyla DÖF menüsü | Menüde yok; API de reddeder |
| 6 | İSG hesabıyla kaydı sil | Diğer oturumlarda en geç 60 sn içinde kaybolur |
| 7 | Yönetim Paneli → Kayıt geçmişi | Tüm işlemler gerçek kullanıcı adıyla |
| 8 | Raporlar → Excel ve PDF | Dosyalar indirilir, Türkçe karakterler doğru |
| 9 | Telefondan giriş | Menü çekmeceye dönüşür, formlar tam ekran açılır |

## 7. Güvenlik ve işletim ayarları

- **Hız sınırı:** Security → WAF → Rate limiting: `/api/*` için IP başına dakikada 120 istek, aşımda 1 dk engel.
- **Yedek:** D1 Time Travel ile geçmiş bir ana geri dönülebilir. Ek olarak haftalık dışa aktarma: `npm run db:backup` (çıktıyı şirket içi güvenli alanda saklayın).
- **Günlükler:** `observability` açık; Workers → galata-wind-isg-pilot → Logs.
- **Güvenlik başlıkları:** `public/_headers` içinde CSP, çerçeve engeli ve diğer başlıklar tanımlı.
- **KVKK:** İş kazası kayıtları sağlık verisi (özel nitelikli kişisel veri) içerebilir. Veritabanı Batı Avrupa'da (`weur`) tutulur; bu yurt dışına aktarım anlamına gelir. Pilot başlamadan önce hukuk/KVKK birimiyle aydınlatma metni ve aktarım dayanağını netleştirin. Pilotta gerçek kişi adları yerine baş harf kullanmak da bir seçenektir.

## 8. Maliyet (pilot ölçeği)

- Zero Trust Access: 50 kullanıcıya kadar ücretsiz plan.
- Workers ve D1: ücretsiz katman çoğu pilot için yeterli. Portal verileri 60 saniyede bir ve yalnızca değişen kayıtları çeker. 50'den fazla aktif kullanıcı ya da uzun saklama süresi gerekirse Workers Paid planına geçin.

## 9. Intranet (Galata Power) ile uyum

- **Logo:** Galata Wind logosu portal dosyasına gömülüdür (üst çubuk, giriş ekranı ve PDF raporlar). Ayrı bir dosya yüklemeye gerek yoktur; koyu temada logo beyaz bir zemin üzerinde gösterilir.
- **Intranetten bağlantı:** Galata Power → Bilgi Bankası'na "İSG Portalı" adlı bir *Harici Link* ekleyin (`https://isg.<alan-adınız>`). İstenirse üst menüye de bir öğe olarak eklenebilir; iki sistem aynı Microsoft hesabıyla açıldığı için kullanıcı ikinci kez şifre girmez.
- **Intranet içine gömme (iframe):** Varsayılan olarak kapalıdır (`frame-ancestors 'none'`). Gerekirse `public/_headers` içindeki değeri `frame-ancestors https://galatapower.galatawind.com.tr` yapın ve `X-Frame-Options` satırını kaldırın. Access oturum çerezi üçüncü taraf bağlamında bazı tarayıcılarda engellenebildiği için yeni sekmede açmak daha sorunsuzdur.

## 10. Pilotta bilinen sınırlar

- **E-posta:** Kuyruktaki e-postalar 5 dakikada bir Microsoft Graph ile gönderilir (bkz. *E-posta gönderimi*). Secret'lar girilmezse bildirimler yalnızca kuyruğa yazılır. Yönetim Paneli'ndeki durum sütunu sayfa yenilenince güncellenir.
- **Dosya ekleri:** Kayıt içinde saklanır; fotoğraflar otomatik küçültülür, diğer dosyalar en fazla 140 KB. Sonraki adım: R2 depolama ya da SharePoint.
- **Eş zamanlılık:** Aynı kaydı iki kişi aynı anda düzenlerse son kaydeden geçerli olur.
- **Kayıt geçmişi:** Ekranda son 45 gün gösterilir; tamamı veritabanında (`logs` tablosu) kalır.

## E-posta gönderimi (Microsoft Graph)

Portal e-postaları önce `logs` tablosuna (`kind = 'eposta'`) yazar. Worker'ın zamanlanmış görevi bu kuyruğu ortak bir posta kutusundan gönderir:

| Zamanlama (UTC) | Görev |
|---|---|
| `*/5 * * * *` | Kuyruktaki e-postaları gönderir, durumunu `Gönderildi` / `Hata` yapar. 3 başarısız denemeden sonra `Hata`; 2 günden eski bekleyen kayıtlar `Atlandı` olur. |
| `0 6 * * MON-FRI` | Hafta içi 09:00 (TR): termini geçen ya da 3 gün içinde dolacak açık DÖF'ler için her sorumluya tek özet e-posta kuyruğa yazar. |

Gönderilen durumlar: yeni DÖF (sorumlu + ekip yöneticisi), DÖF sorumlusu değişince, DÖF "Doğrulama Bekliyor"a geçince (İSG), termin hatırlatmaları ve portalın kuyruğa aldığı diğer bildirimler. DÖF e-postaları DÖF no, başlık, termin, durum, planlanan faaliyet ve portal bağlantısı içerir.

**1. Gönderen posta kutusu:** Exchange'de ortak (shared) bir kutu açın, ör. `isg-portal@galatawind.com.tr` (lisans gerekmez).

**2. Entra uygulama kaydı:** Entra → **App registrations → New registration** ("İSG Portalı E-posta"). **API permissions → Microsoft Graph → Application permissions → `Mail.Send`** → **Grant admin consent**. **Certificates & secrets** altında istemci sırrı oluşturun (bitiş tarihini takvime not edin).

**3. İzni tek kutuyla sınırlayın (zorunlu):** `Mail.Send` uygulama izni varsayılan olarak kiracıdaki *tüm* kutulardan gönderime izin verir. Exchange Online PowerShell'de:

```powershell
New-DistributionGroup -Name "ISG Portal Mail" -Type Security -Members isg-portal@galatawind.com.tr
New-ApplicationAccessPolicy -AppId <CLIENT_ID> -PolicyScopeGroupId "ISG Portal Mail" -AccessRight RestrictAccess -Description "İSG portalı yalnızca kendi kutusundan gönderir"
Test-ApplicationAccessPolicy -AppId <CLIENT_ID> -Identity isg-portal@galatawind.com.tr   # AccessCheckResult: Granted
```

**4. Worker secret'ları:** Cloudflare → Workers → `galata-wind-isg-pilot` → **Settings → Variables and Secrets** → tür **Secret**:

| Secret | Değer |
|---|---|
| `GRAPH_TENANT_ID` | Directory (tenant) ID |
| `GRAPH_CLIENT_ID` | Application (client) ID |
| `GRAPH_CLIENT_SECRET` | İstemci sırrının *Value* alanı |
| `MAIL_FROM` | `isg-portal@galatawind.com.tr` |

Secret'lar `wrangler deploy` ile silinmez. Zamanlamalar ve `PORTAL_URL` `wrangler.jsonc` içindedir; deploy ile gelir.

**5. Kontrol:** Workers → **Logs** içinde "E-posta gönderimi kapalı" uyarısı görünmemeli. Bir DÖF açıp 5 dakika içinde Yönetim Paneli → E-posta bildirimleri'nde durumun `Gönderildi` olduğunu (sayfayı yenileyerek) kontrol edin. `Hata` görünürse hata metni kayıtta (`hata` alanı) ve Worker günlüklerindedir.

## Video eğitimleri

**Çalışan → Video Eğitimler** sekmesi, İSG'nin tanımladığı eğitimleri sıralı bölümler halinde sunar. Bir eğitimde **video** ve **etkileşimli (HTML)** bölümler karışık sıralanabilir. Eğitim adı konu başlığıdır (ör. *Elektrik Riski Eğitimi*), bölümler onun altında "Bölüm 1: Elektrik nedir?" biçiminde numaralanır; numara sıradan gelir. Karttaki **Bölüm ekle** ile sonradan bölüm eklenebilir; yayındaki eğitimi bitirmiş olanlar yeni bölümü de tamamlar, geçtikleri sınav ve belgeleri geçerli kalır.

- **Eğitim bilgileri:** Ad, konu (Yönetmelik Ek-1 listesi ya da "Ek-1 dışı"), içeriği hazırlayan ve içerik sürümü zorunludur. Konu, hazırlayan ve sürüm, sınav geçildiği andaki haliyle katılım belgesine yazılır. Tüm eğitimler şimdilik **destekleyici** sayılır; belgede "temel İSG eğitimi yerine geçmez" ibaresi yer alır.
- **Taslak ve zorunlu sınav (sunucu modunda):** Yeni eğitim `taslak: true` olarak kaydedilir ve yalnızca İSG'ye görünür; sınavı eklenince yayına girer, sınavı silinirse taslağa döner (bu sürede çalışanlar belgelerini de açamaz). Alanı yalnızca sunucu değiştirir. Bu kuraldan önce eklenmiş sınavsız eğitimler yayında kalır, İSG'ye "Sınav eksik" uyarısı gösterilir.

- **Eğitim ekleme (yalnızca İSG):** "Eğitim ekle" ile eğitim bilgilerini girin, **Video bölümü ekle** ve **Etkileşimli bölüm ekle** ile bölümleri sırayla ekleyin. MP4 ve HTML dosyaları formdan yüklenebilir (bkz. *Dosya yükleme*). Dosya yüklenmezse her video için bir **YouTube** bağlantısı (`youtube.com/watch?v=…`, `youtu.be/…`, `/embed/`, `/shorts/`) ya da doğrudan video dosyasına giden, herkesin açabildiği bir **https** bağlantısı gerekir (ör. `https://…/egitim.mp4`). YouTube videosu "Herkese açık" veya "Liste dışı" olmalı ve gömülmeye izin vermelidir; oynatma listesi bağlantıları desteklenmez. YouTube, gizlilik odaklı `youtube-nocookie.com` gömme adresiyle oynatılır (CSP: `script-src` içinde `www.youtube.com`, `frame-src` içinde `www.youtube-nocookie.com`). Süre bağlantıdan otomatik okunur; okunamazsa `dk:sn` olarak elle girilir. Sonradan "Düzenle" ile yeni video eklenebilir, sıra ↑/↓ ile değiştirilebilir; izleme ilerlemesi korunur.
- **İzleme kuralları:** İleri sarma ve hızlandırma kapalıdır, geri sarma serbesttir. Video sonuna kadar izlenince **İleri** düğmesi açılır ve sonraki bölüme geçilir; önceki bölüm bitmeden sonraki açılmaz. Kullanıcı kaldığı videodan ve saniyeden devam eder. Sunucu da denetler: izlenen konum, videonun açılmasından bu yana geçen gerçek süreyi aşamaz ve bölümler sırayla tamamlanır.
- **İzleme raporu:** İSG tüm çalışanları, yönetici kendi ekibini görür (başlamayanlar dahil); Excel/PDF'e aktarılabilir. İSG, bir çalışanın ilerlemesini "Sıfırla" ile baştan başlatabilir. Tamamlanan videolar kayıt geçmişine yazılır.
- **Sınav ve katılım belgesi (yalnızca sunucu modunda):** İSG, eğitim kartındaki **Sınav ekle / Sınavı düzenle** ile çoktan seçmeli (2–6 seçenek, tek doğru cevap) sorular girer. Çalışan tüm bölümleri bitirince **Sınava gir** açılır. Geçme notu 100 üzerinden **60**'tır; ilk sınav dahil **3 deneme** hakkı vardır (ilk sınav + 2 ek hak). Sorular her denemede karışık gelir; başlanan deneme hak sayılır, yarım kalırsa aynı sırayla devam edilir. Üç hakta da kalan çalışanın video ilerlemesi sıfırlanır, eğitimi baştan izler ve 3 yeni hak kazanır (eğitim turu +1); eski denemeler kayıtta kalır. Sınavı geçene **Katılım belgesi** (PDF, `SRT-YYYY-NNNN` numaralı) verilir; belge yalnızca sınavı geçenlere verilir. Puan, geçme kararı ve sertifika numarası sunucuda hesaplanır; cevap anahtarı (`sinavtanim`) çalışanlara hiç gönderilmez, yalnızca İSG okuyabilir. Yeni koleksiyonlar `docs` tablosunu kullanır, şema değişikliği gerekmez: `sinav` (özet), `sinavtanim` (sorular ve cevaplar), `sinavdenemeleri` (kullanıcı başına deneme geçmişi, `<eğitim>:<kullanıcı>`).
- **Sınav raporu:** **Video Eğitimler → Sınav sonuçları** sekmesi her denemeyi (eğitim turu, deneme no, tarih, doğru sayısı, puan, sonuç, belge no) listeler; İSG tüm çalışanları, yönetici kendi ekibini görür; Excel/PDF'e aktarılır, satırdaki **PDF** düğmesi o kişinin katılım belgesini indirir. İzleme raporunda da sınav durumu, son puan ve belge no sütunları bulunur.
- **Etkileşim noktaları (aralıklı soru ve bilgi pencereleri, yalnızca sunucu modunda):** İSG, eğitim kartındaki **Etkileşim noktaları** ile her videoya saniye bazlı noktalar ekler (videoya en fazla 20). **Bilgi** penceresi "Okudum, devam et" ile, **soru** penceresi (tek doğru cevap) doğru cevapla kapanır; yanlış cevap sınırsız tekrar denenir ve yanlış sayısı kayda geçer. Video, cevaplanmamış ilk noktada durur ve pencere kapatılamaz; sunucu da o noktanın zamanını izlenen konumun üst sınırı sayar ve tüm noktalar tamamlanmadan videoyu bitirmez. Noktalar videonun bitişinden en az 3 sn önce olmalıdır. Doğru cevaplar (`noktatanim`) çalışanlara gönderilmez; noktalar (`nokta`) ve çalışanın cevapları (`videoilerleme.nokta`) mevcut `docs` tablosundadır, şema değişikliği gerekmez. Eğitim tekrarında noktalar da sıfırlanır.
- **Sekme ve pencere kuralları:** Tarayıcı sekmesinin kapatılması web sayfasından **engellenemez**. Bunun yerine: sekme arka plana geçince video durur ve o süre izlenen süreye sayılmaz; izlenirken sayfadan ayrılmaya çalışılırsa tarayıcı onay ister; ayrılma "çıkış" olarak kaydedilir ve çalışan son doğrulanan noktadan devam eder.
- **Giriş-çıkış kayıtları:** Her video açılışı bir oturumdur (giriş = ilk oynatma; çıkış = sayfadan ayrılma, yoksa son etkinlik; izlenen süre, oturumun gerçek süresini aşamaz). **Video Eğitimler → Giriş-çıkış kayıtları** sekmesi giriş, çıkış, oturum süresi ve izlenen süreyi listeler (Excel/PDF). Kayıtlar çalışan başına son 80 oturumla sınırlıdır ve eğitim tekrarında silinmez; İSG'nin "Sıfırla" düğmesi ise ilerleme kaydıyla birlikte oturum kayıtlarını da siler. İzleme raporunda etkileşim noktası sayısı ve yanlış cevap sayısı da görünür.
- **Barındırma notu (dosya bağlantıları):** Videoyu barındıran sunucu HTTP Range isteklerini desteklemelidir (SharePoint, OneDrive, R2 ve CDN'ler destekler); desteklemezse kaldığı yerden devam özelliği çalışmaz ve video baştan başlar. Tarayıcı uyumu için video MP4 (H.264/AAC) olmalıdır.

### Dosya yükleme (R2)

- **Depo:** `wrangler.jsonc` içindeki `EGITIM` bağlantısı, `isg-egitim` adlı R2 deposudur. Depo herkese kapalı olmalıdır (r2.dev adresi ve özel alan adı kapalı); dosyaları Worker, yalnızca oturum açmış portal kullanıcılarına `/api/dosya/<anahtar>` ile sunar (Range destekli). Panel kurulumunda depo Worker'a `EGITIM` adıyla elle bağlanır.
- **Yükleme (yalnızca İSG):** `.mp4` ve `.html`, dosya başına en fazla 95 MB (Cloudflare istek sınırı 100 MB). Sunucu dosyanın ilk baytlarını denetler, türü uymayanı siler. `isg-egitim` mesajı içermeyen HTML dosyası **süreli bölüm** (`sureli: true`) olarak kaydedilir: dosya değiştirilmez, geçen süreyi sunucu sayar (20 sn'de bir bildirim; sekme gizliyken durur) ve bölümün süresi dolunca çalışan "Bölümü bitirdim" ile tamamlar. Portal bu dosyalarda içerideki soruların yapıldığını göremez.
- **Süre tahmini (HTML):** Form, gömülü video/ses süresi ile metnin okunma süresini (dakikada 130 kelime) toplar, 30 sn'ye yuvarlar (en az 1 dk). Elle yazılan süre korunur; **Süreyi hesapla** düğmesi yeniden hesaplar. Tahmindir, soru çözme süresini içermez.
- **Güvenlik:** Yüklenen HTML, `sandbox allow-scripts` içeren bir CSP ile sunulur; adresi doğrudan açılsa bile portalın oturumuna ve API'sine erişemez.
- **Silme:** Bölüm ya da eğitim silinince veya dosya değiştirilince eski dosya depodan **silinmez**; gerekirse R2 panosundan elle silinir.

### Etkileşimli bölüm (HTML)

"Eğitim ekle" formunda **Etkileşimli bölüm ekle** ile başlık, **dosya yolu** (ör. `/egitimler/elektrik-riski-bolum1.html`) ve **süre** (`dk:sn`; yüklenen dosyada otomatik tahmin edilir) girilir. Bölümün türü kayıtta `dosya` (etkileşimli) ya da `url` (video) alanından anlaşılır ve sonradan değiştirilemez; bölümü kaldırıp yenisini ekleyin. Eski tek dosyalık eğitimler ve ilerleme kayıtları olduğu gibi çalışır (veri taşıma gerekmez).

- **Dosyanın yeri:** Dosya formdan yüklenir ya da depoda `public/egitimler/` klasörüne konur ve `main`'e gönderilince deploy ile yayınlanır. Yalnızca yüklenen dosyalar ve portalın kendi `/egitimler/` yolundaki `.html` dosyaları kabul edilir; dış adres, `..`, boşluk ve sorgu dizgisi reddedilir (hem formda hem sunucuda). Dosya adında boşluk olmamalıdır. Cloudflare statik dosyaları `.html` uzantısız adrese yönlendirir (307); çerçeve bu yönlendirmeyi kendiliğinden izler. **Panel kurulumunda** (tek dosyalık Worker) statik dosya sunulmadığı için etkileşimli eğitim yalnızca proje (wrangler) kurulumunda çalışır.
- **Oynatıcı:** Dosya `sandbox="allow-scripts"` çerçevede açılır (`allow-same-origin` yok): eğitim portalın sayfasına, çerezlerine ve API'sine erişemez. Çerçeve 1280:784 oranındadır; telefon dik tutulursa "yan çevirin" uyarısı çıkar.
- **İlerleme mesajları:** Eğitim `postMessage` ile `{kaynak:"isg-egitim", surum:1, egitim, olay:"hazir|basladi|ilerleme|tamamlandi", yuzde, adim, toplam, deneme}` gönderir. Köken `"null"` olduğundan portal yalnızca `event.source === iframe.contentWindow` ve `kaynak === "isg-egitim"` olan mesajları kabul eder, diğerlerini yok sayar; kabul edilenleri `/api/etkilesim` ile sunucuya iletir.
- **Kayıt kuralları (sunucuda):** Kullanıcı oturumdan, saatler sunucudan alınır. Kayıt mevcut `videoilerleme` belgesine yazılır (`baslama`, `bitis`, giriş-çıkış `oturum` listesi; bölüm başına `etk.<bölüm>` içinde `yuzde`, `adim/toplam`, `deneme`). Eğitimin bildirdiği yüzde en fazla 99 olur; 100 yalnızca kabul edilen tamamlamayla yazılır. Aynı oturumda "basladi" ile "tamamlandi" arası **60 saniyeden kısaysa** tamamlandı sayılmaz (çalışana uyarı, kayıt geçmişine "Tamamlama reddedildi"). Tamamlanan kayıt tekrar açılışta geri düşmez (yüzde, bitiş ve deneme ilk tamamlamadaki gibi kalır); yalnızca İSG'nin "Sıfırla"sı ya da 3 hakta da kalınan sınav sonrası eğitim tekrarı sıfırlar.
- **Rapor ve sınav:** Eğitim kartı ve izleme raporu ilerleme yüzdesini, durumu (Başlamadı / Devam Ediyor / Tamamlandı), başlama ve bitişi gösterir; Excel'e tür ve soru denemesi sütunları da aktarılır. Video etkileşim noktaları etkileşimli bölümlerde kullanılmaz.
- **Güvenlik başlıkları:** `public/_headers` yalnızca `/egitimler/*` için genel CSP ve `X-Frame-Options`'ı kaldırıp yerine şunları koyar: aynı siteden çerçeveleme (`frame-ancestors 'self'`, `X-Frame-Options: SAMEORIGIN`), satır içi script/style, `blob:`/`data:` medya; dışarıya bağlantı yok (`connect-src 'none'`). Portalın kendi CSP'sine yalnızca `frame-src 'self'` eklendi; geri kalanı değişmedi.

## Yerel geliştirme (isteğe bağlı)

```bash
cp .dev.vars.example .dev.vars   # DEV_EMAIL'i ADMIN_EMAILS ile aynı yapın
npm run db:schema:local && npm run db:seed:local
npm run dev                      # http://localhost:8787
```

`.dev.vars` yalnızca yerelde kullanılır ve canlıya yüklenmez.

## Dosyalar

```
wrangler.jsonc       Worker, D1, alan adı ve Access ayarları
src/index.js         API: kimlik doğrulama, yetki, veri
public/index.html    Portal arayüzü
public/_headers      Güvenlik başlıkları
schema.sql           D1 tabloları
seed.sql             Başlangıç tanımları (sahalar, ekipler)
.dev.vars.example    Yerel geliştirme örneği
panel/worker.js      Panodan kurulum için tek dosya (arayüz gömülü)
KURULUM-PANEL.md     Panodan adım adım kurulum
worker.template.js   Worker kaynağı (build.py ile src/ ve panel/ üretilir)
build.py             Arayüz değişince: python3 build.py
```
