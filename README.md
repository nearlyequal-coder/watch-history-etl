# watch-history-etl

Google Takeout から書き出した YouTube / YouTube Music のデータを、ブラウザの中だけで読み込み、動画IDのみのプレイリストCSVへタイトル等を補完・構造化するローカル完結ツール（試作 v0.2 ベース）です。

## 目的

Google Takeout のプレイリストCSVには動画IDと追加日時しか含まれないことがあります。このツールは、同じ Takeout 内の視聴履歴と `Music library songs.csv` からローカルで動画ID辞書を作成し、外部通信なしでプレイリストCSVへタイトルやチャンネル／アーティスト名を補完し、YouTube / YouTube Music の分離結果と補完率を定量的に確認することを目的としています。

## 機能（3点のみ）

1. **内容からの種別推定と読み込み**: ファイル名やCSVヘッダー名に依存せず、中身からデータ種別を推定して読み込みます（ZIPファイルの直接読み込みに対応）。
2. **YouTube / YouTube Music の分離**: `header`、`music.youtube.com` ドメイン、チャンネル名末尾の ` - Topic` / ` - トピック` を組み合わせて分離します。広告レコードは既定で除外し、削除済み・非公開動画は ID が残るものと ID が消えたものを分けて集計します。
3. **プレイリストCSVへのタイトル補完**: 視聴履歴と `Music library songs.csv` から動画ID辞書を作成し（視聴履歴を優先）、プレイリストCSVへタイトル・チャンネルまたはアーティスト名・視聴済み有無を補完します。

## 制約（ローカル完結・外部通信なし）

- **完全ローカル処理**: すべての処理は利用者のブラウザ内で完結します。ファイルや動画タイトルが外部サーバーへ送信されることはありません（ブラウザの開発者ツールのネットワークタブで外部通信が発生しないことを確認できます）。
- **ゼロ依存・ビルド不要**: バニラ HTML / CSS / JS の5ファイル（`app/index.html`、`app/style.css`、`app/core.js`、`app/zip.js`、`app/app.js`）のみで動作します。外部ライブラリ、CDN、YouTube Data API、スクレイピングは一切使用していません。ZIP展開もブラウザ標準の `DecompressionStream` のみを使用します。
- **実データは含めない**: リポジトリ内のサンプル（`app/sample/`）とテスト（`app/test/`）はすべて合成データのみを使用しています。実 Takeout データや実タイトルを含む出力CSVをリポジトリへ追加しないでください。

## 使い方

1. `app/index.html` をブラウザ（Mac の Chrome 等）で開きます。
   - ファイルを直接ブラウザで開くほか、リポジトリの `app/` フォルダ内でローカル静的サーバーを起動して開くこともできます。
     ```bash
     cd app
     python3 -m http.server 8000
     ```
     起動後、ブラウザで `http://localhost:8000/` を開きます。
2. 画面のファイル選択から、Google Takeout の `.zip` ファイル（複数ZIPの同時選択可）または解凍済みの対象ファイルを選びます。
   - 動作確認には `app/sample/` 配下の合成サンプルデータを使用できます。
3. 処理完了後、画面に測定結果と先頭10件のプレビューが表示されます。
4. 「補完済みCSVをダウンロード」「未補完ID一覧CSVをダウンロード」から結果を保存できます。

詳しい仕様やZIP読み込みの制限は [`app/README.md`](app/README.md)、MVP計画と判定基準は [`MVP_PLAN.md`](MVP_PLAN.md)、実データでの検証手順は [`HOW_TO_TEST.md`](HOW_TO_TEST.md) を参照してください。

## 入力と出力

### 入力

- **視聴履歴**: `watch-history.json`、または視聴履歴 HTML（例: `再生履歴.html`）
- **プレイリスト CSV**: 後で見る、高評価、各カスタムプレイリストの CSV（11文字の動画ID列と追加日時列を内容から推定）
- **ライブラリ CSV**: `Music library songs.csv`（存在する場合）
- **Google Takeout の ZIP ファイル**: 上記を含む `.zip` ファイル（`File.slice()` で末尾の EOCD・セントラルディレクトリと対象拡張子 `.json` / `.csv` / `.html` / `.htm` の範囲だけを部分読み込み・展開し、動画等の対象外エントリのデータ範囲は読み込みません。対応圧縮方式は stored / deflate、展開後サイズ上限は1件あたり256MB、1回の選択で合計512MB）

### 出力

- **画面上の測定結果**: 入力合計サイズ、処理時間、視聴履歴総件数、広告除外件数、YouTube / YouTube Music / 判定不能の件数、削除・非公開動画件数（IDあり／IDなし）、プレイリスト件数、補完内訳・補完率、先頭10件プレビュー
- **`enriched-playlists.csv`**: 補完済みプレイリスト CSV（`Playlist, Video ID, Added At, Title, Channel / Artist, Source, Watched`）
- **`unmatched-ids.csv`**: 未補完の動画ID一覧 CSV（`Playlist, Video ID, Added At`）

## テストの実行方法

Node.js の標準モジュールのみで実行でき、追加パッケージのインストールは不要です。リポジトリを clone した直後から、合成ZIPフィクスチャの生成を含めて全テストを再現できます。

### 一括実行（推奨）

リポジトリ直下で次を実行します。パーサー・突合テスト、合成ZIPフィクスチャ生成、ZIP読み込みテストを順に実行します。

```bash
node app/test/run-all.js
```

### 個別実行

```bash
node app/test/test.js          # パーサー・突合ロジックのテスト
node app/test/make-fixture.js  # 合成ZIPフィクスチャ（app/test/fixtures/sample-takeout.zip）の生成
node app/test/test-zip.js      # ZIP読み込み・パイプラインのテスト（フィクスチャ未生成時は自動生成）
```

※ 生成される `app/test/fixtures/sample-takeout.zip` は `.gitignore` 対象のため、テスト実行後にリポジトリへ追跡ファイルは増えません。

## 現時点での範囲外（未実装）

- 数百MB級ファイルのストリーミング処理
- ZIP64形式・暗号化ZIP・deflate 以外の圧縮方式への対応
- 過去の Takeout との差分比較
- 他サービス向けの出力形式（Obsidian、Notion、Last.fm、M3U など）

## ライセンス

[MIT License](LICENSE)

## 注記

このツールは Google LLC および YouTube と提携したものではなく、公式製品でもありません。YouTube、Google Takeout は Google LLC の商標です。
