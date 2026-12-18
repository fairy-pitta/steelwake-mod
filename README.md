# STEELWAKE（改造版）

> これは [GitHub30/opus55-bnw](https://github.com/GitHub30/opus55-bnw) を個人で改造した非公式版です。元のゲームの著作権は原作者にあります。
> 変更点: 自軍の開始資金 2 倍・資金の回復 3 倍、全ステージでティア 3 まで研究可能、オンラインランキングと診断データ送信は無効。
> 改造版: https://fairy-pitta.github.io/steelwake-mod/ ／ 以下は元の説明です。

**Hold the strait. Break the citadel.** — ブラウザで遊べるフォトリアル 3D の海戦シージ・ストラテジー。

▶ **Play:** https://github30.github.io/opus55-bnw/

STEELWAKE は、2 つの沿岸要塞が海峡をはさんで向き合うレーン制圧型のリアルタイムストラテジーです。
軍艦・潜水艦・航空機を生産して前線に送り、要塞を強化し、特殊攻撃で戦況を動かして、敵（Ember Armada）の要塞を破壊します。
名前・勢力・ユニット・要塞・UI・効果音・BGM はこのプロジェクトのオリジナルで、3D モデル・テクスチャ・フォントはすべてコードで生成しています。例外として、勝利時・敗北時の楽曲（`public/audio/win.m4a` / `win2.m4a` / `lose.m4a`。勝利時は 2 曲から 50% ずつ）はオーナーが用意したファイルです。
もうひとつの例外は読み込み画面の遊び方イラスト 7 枚（`public/loading/`）で、Google の画像生成モデル Nano Banana 3（`gemini-nano-banana-3`）で生成しました（`scripts/loading-art.ts`）。文字・ロゴ・記章・旗を含めない指示で生成し、全解像度で確認したうえで使っています。
左の陣地（プレイヤー側）には台湾（中華民国）の国旗、右の陣地には中華人民共和国の国旗が掲げられています。

## 特徴

- **フォトリアル 3D（自作 WebGPU エンジン）**: three.js などの 3D ライブラリを使わず、WebGPU と WGSL で書いた独自レンダラー（`src/gpu`）で描画します。逆 Z 深度、PBR（GGX・多重散乱補正・クリアコート・布の光沢）、4 段カスケードシャドウ、空からの IBL（GGX プリフィルタ + 球面調和）、スクリーンスペース AO（間接光のみ）、4× MSAA、HDR ブルーム、ACES/AgX トーンマッピング。海は Gerstner うねり + FFT 波（コンピュートシェーダー、白波・泡）、空は物理ベースの大気 LUT とボリュームクラウド（雲の影つき）、断面の海中はコースティクスと光の筋。天候と時間帯は夜明け・昼・曇天・夕暮れ・嵐・夜など。
- **動作環境**: WebGPU 対応ブラウザ（Chrome / Edge 113+、Safari 26+、Firefox 141+ など）。非対応のブラウザでは案内を表示します。
- **Rust / WebAssembly**: 要塞の地形（ノイズ場 + Surface Nets で約 25 万三角形）を Rust（`wasm/`、依存なし・SIMD128）で生成し、TypeScript 版より 4〜7 倍高速です（結果はビット単位で一致）。
- **ゲーム内容**: キャンペーン 12 ステージ、スカーミッシュ（難易度 5 段階）、13 種類のユニット（水上艦 6・潜水艦 2・航空機 4・空母から発艦するドローン 1）、要塞アップグレード、特殊攻撃。速度 1×/2×/3×、一時停止。
- **操作**: マウス・タッチ・キーボードに対応（ドラッグ/ピンチでカメラ、数字キーと文字キーで生産）。
- **読み込み画面**: 戦いのコツ 7 項目を、フォトリアルなイラストと 5 言語の解説でスライド表示（7 秒ごとにクロスフェード、ドット・← →・タップで切り替え、一時停止ボタンあり、次回は続きのコツから）。画像は端末の画面に合う 1 サイズ（AVIF、960〜2560 px）だけを、ランディングページのアイドル時に prefetch し、Play を押した瞬間に最初の 2 枚を preload します。
- **PWA**: インストール可能、オフラインで遊べる、プレイ開始時に横画面フルスクリーンへ自動切り替え（API が使えない端末では CSS で回転）。
- **5 言語**: 日本語・English・中文・한국어・Tiếng Việt。国旗付きドロップダウンで切り替え、初期値はブラウザの言語。
- **ライト/ダークテーマ**、OGP、構造化データ（JSON-LD）、sitemap、hreflang、`llms.txt` / `llms-full.txt`。
- **オンラインランキング**: 戦闘が終わるたびに勝敗とスコアを自動登録し、ステージ／難易度ごとの順位を表示（Cloudflare Workers + D1、`ranking/`）。保存するのは指揮官名・ランダムなプレイヤー ID・戦績のみで、アカウントや IP アドレスは保存しません（レート制限用に日ごとのソルト付きハッシュのみ）。localhost / 127.0.0.1 からの開発・テスト実行は、`localStorage['sw.ranking.local'] = '1'` のときだけ登録します（表示はします）。
- **品質の自動調整**: 端末性能に合わせて Low/Medium/High/Ultra を選び、動的解像度でフレームレートを保ちます。
- **診断データ（不具合調査用）**: エラー、未処理の Promise 拒否、リソースの読み込み失敗、ゲームの起動失敗、WebGL/WebGPU のコンテキスト・デバイス喪失、クラッシュ（表示中のページが終了したことを次回訪問時に検出）、フレームレートと、User-Agent・UA Client Hints・画面・GPU（WebGPU アダプタ / WebGL レンダラー）などの端末情報を、ランキングと同じ Cloudflare Worker（`POST /v1/t` → D1 の `telemetry` テーブル）へ送信します（`src/app/telemetry.ts`）。ID はページを開くたびに変わるランダムな値で、Cookie は使わず、IP アドレスは保存しません（レート制限用に日ごとのソルト付きハッシュのみ）。90 日後に自動削除。設定 →「診断データを送信」でオフにできます。ランディングページは何か起きたときだけ送信モジュールを読み込むので、通常の表示では通信しません。localhost / 127.0.0.1 からは `localStorage['sw.tm.local'] = '1'` のときだけ送信します。

## 開発

```bash
npm ci
```

```bash
npm run dev
```

```bash
npm run typecheck
```

```bash
npm run wasm   # Rust → src/wasm/steelwake.wasm（要 rustup target add wasm32-unknown-unknown。生成物はコミット済み）
```

```bash
npx tsx --test src/game/test/*.test.ts src/wasm/test/*.test.ts
```

```bash
BASE_PATH=/opus55-bnw/ SITE_URL=https://github30.github.io/opus55-bnw/ npm run build
```

ビルドは `vite build` のあと `scripts/postbuild.mjs` が各言語ページ（`/ja/` `/zh/` `/ko/` `/vi/`）、sitemap、robots、llms.txt、404、Service Worker を書き出します。
`main` と作業ブランチへの push で GitHub Actions（`.github/workflows/deploy.yml`）が GitHub Pages にデプロイします。

### 便利なスクリプト

| コマンド | 内容 |
| --- | --- |
| `npx tsx scripts/simtest.ts --seeds=2` | シミュレーションのバランス検証（AI 同士の対戦） |
| `npx tsx scripts/audiotest.ts` | 手続き生成オーディオのオフライン検証 |
| `npx tsx scripts/lighthouse.ts` | ビルド済み `dist` に Lighthouse を実行 |
| `npx tsx scripts/render-assets.ts` | 実際のゲーム画面からヒーロー画像・OG 画像・PWA スクリーンショット・ユニットのサムネイルを生成 |
| `npx tsx scripts/icons.ts` | アプリアイコンとファビコンを生成 |
| `GEMINI_API_KEY=… npx tsx scripts/loading-art.ts [--only=counters,…] [--encode-only]` | 読み込み画面のイラストを Nano Banana 3 で生成し、AVIF 4 サイズに変換（キーは環境変数からのみ読み、保存しません。プロキシ環境では `NODE_USE_ENV_PROXY=1`） |

`dev/*.html` は各モジュールのサンドボックスです（エンジン、海洋環境、艦艇、ユニット、要塞、エフェクト、HUD、オーディオ、静止画キャプチャ）。ヘッドレス Chromium で WebGPU を描画するには `--enable-unsafe-webgpu --enable-features=Vulkan --use-vulkan=swiftshader --use-angle=vulkan --use-webgpu-adapter=swiftshader` が必要です（`scripts/render-assets.ts` 参照）。

## 構成

```
src/landing/   静的ランディングページ（Lighthouse 最適化、ゲーム本体は遅延読み込み）
src/i18n/      辞書（ランディング / ゲーム）、国旗アイコン、言語メニュー
src/app/       ゲーム本体の統合（GameApp、カメラ、入力、設定、進行状況、PWA/全画面）
src/game/      決定論的シミュレーションと AI（描画に依存しない）
src/gpu/       自作 WebGPU エンジン（数学・ジオメトリ・シーン・マテリアル・レンダラー・ポストエフェクト、PORTING.md）
src/render/    ゲーム用の描画: 海洋・空・海中、艦艇/潜水艦/航空機モデル、要塞、エフェクト
src/wasm/      WebAssembly ローダーと生成済み steelwake.wasm
wasm/          Rust ソース（`npm run wasm` で src/wasm/steelwake.wasm を再生成）
src/ui/        HUD とメニュー
src/audio/     Web Audio による効果音・環境音・音楽の手続き生成、勝敗時の楽曲再生
ranking/       ランキング + 診断データ API（Cloudflare Worker + D1、deploy.sh、telemetry.sh）
scripts/       ビルド後処理、アセット生成、検証
docs/DESIGN.md 設計ドキュメント
```

## 診断データの見方

`ranking/telemetry.sh` が D1 に読み取り専用の SQL を投げます（認証は `deploy.sh` と同じ環境変数 `CLOUDFLARE_API_TOKEN`、または `CLOUDFLARE_API_KEY` + `CLOUDFLARE_EMAIL`）。

```sh
bash ranking/telemetry.sh summary 24        # 直近 24 時間: 種類別件数、エラー上位 20（件数・初回/最終・多いブラウザ）、クラッシュ、WebGPU 対応率、GPU、FPS
bash ranking/telemetry.sh recent 50         # 新しい順に 50 件
bash ranking/telemetry.sh session <id>      # 1 回のページ表示の全イベントと端末情報・スタック
bash ranking/telemetry.sh sql "SELECT kind, COUNT(*) FROM telemetry GROUP BY kind"   # SELECT / WITH のみ
```

## Third-party

実行時に読み込む外部ライブラリはありません（3D エンジン・WebAssembly モジュール・アセットはすべてこのリポジトリ内のコードです）。
