# 人生ルーレット

ルーレットを回して島のマスを進む、報道特番風の3D人生すごろく。
宵宮ゲームズ制作。1〜4人のオフライン対戦に加えて、クイックマッチとルームコードによるオンライン対戦ができる。

## フォルダ構成

| パス | 中身 |
|---|---|
| `public/index.html` | ゲーム本体（1ファイル完結。three.js は cdnjs から読み込み） |
| `worker/src/index.js` | 対戦サーバー（Cloudflare Workers ＋ Durable Objects） |
| `worker/wrangler.toml` | 対戦サーバーの設定 |

## 公開手順

### 1. 対戦サーバーをデプロイする

```sh
cd worker
npx wrangler login
npx wrangler deploy
```

- `wrangler.toml` は `jinsei.emojiclash.com/api/*` をこのWorkerに回す設定になっている。別のドメインで公開するなら `routes` の `pattern` と `zone_name` を書き換える。
- Durable Objects は無料プランで使える SQLite 版を使っている。

### 2. ゲーム本体を Cloudflare Pages で公開する

1. Cloudflare ダッシュボード → Workers & Pages → 作成 → Pages → 「Git に接続」で このリポジトリを選ぶ
2. ビルド設定：フレームワークは「なし」、ビルドコマンドは空欄、**ビルド出力ディレクトリは `public`**
3. カスタムドメインに `jinsei.emojiclash.com` を追加

ゲームは `*.emojiclash.com` で開かれたとき、同じドメインの `/api/*`（＝手順1のWorker）に自動で接続する。

### 別のドメインで公開する場合

`public/index.html` の `SERVER_FALLBACK` を、デプロイ時に表示された Worker のURL（例：`https://jinsei-roulette-server.xxxx.workers.dev`）に書き換える。
URLに `?server=https://...` を付けて一時的に接続先を変えることもできる。

## オンライン対戦の仕組み

- サーバーは「開始の合図（共通の乱数シード）」と「人間プレイヤーの入力（ルーレットを回す・選択肢）」を、届いた順番どおりに全員へ配るだけ。
- ゲームの計算は各ブラウザが同じシードで行うので、全員の画面で同じ展開になる。
- 自分の席以外の入力はサーバーが受け付けない。
- 途中で抜けた人の席は、その時点から全員の画面で同時に CPU に切り替わる。
- クイックマッチは2人以上集まると20秒後に自動で開始（4人そろえば即開始）。足りない席はCPU。

## ローカルで動作確認する

```sh
cd worker
npx wrangler dev --port 8787
```

ブラウザで `public/index.html?server=http://127.0.0.1:8787` を2つのタブで開き、片方でルームを作って、もう片方でコードを入力する。
（ローカル確認では `wrangler.toml` の `routes` をコメントアウトしておく）
