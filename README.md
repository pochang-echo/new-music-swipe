# FreshSwipe · 新歌滑滑

登入 Spotify，依你的聆聽喜好推薦**最近 30 天內發行**的歌，用 Tinder 的方式滑：
右滑（♥ / →）加入「已按讚的歌曲」，左滑（✕ / ←）跳過，`Z` 復原，空白鍵播放。
每次滑動都會調整歌手、廠牌與推薦來源的權重，並優先去找你剛收藏的歌手的其他新作。

純前端（`index.html` + `app.js` + `style.css`），沒有後端、沒有 build 步驟，資料只存在你瀏覽器的 localStorage。

## 線上版

<https://pochang-echo.github.io/new-music-swipe/>

用線上版時，Spotify app 的 Redirect URI 要加上 `https://pochang-echo.github.io/new-music-swipe/`（結尾的 `/` 要有）。

## 本機執行（約 3 分鐘）

1. 到 <https://developer.spotify.com/dashboard> → **Create app**
   - Redirect URI 填 `http://127.0.0.1:8080/`（結尾的 `/` 要有）
   - API 勾選 **Web API**
   - 註：Spotify 目前要求 app 擁有者是 Premium 帳號；其他人要用，需在 app 的 User Management 加入。
2. 複製 app 的 **Client ID**。
3. 在這個資料夾啟動本機伺服器：

   ```bash
   python3 -m http.server 8080 --bind 127.0.0.1
   ```

4. 瀏覽器開 <http://127.0.0.1:8080/>（不能用 `localhost`，Spotify 不接受），貼上 Client ID → 用 Spotify 登入。

想放到網路上用手機滑：把這三個檔案丟到任何 HTTPS 靜態空間（GitHub Pages、Netlify、Cloudflare Pages…），
再把那個網址（頁面上會顯示確切字串）加進 app 的 Redirect URIs 即可。

## 推薦怎麼來的

Spotify 在 2024–2026 陸續移除了 recommendations、相似歌手、歌手曲風、熱門度與 30 秒試聽，
所以這裡用仍然開放的端點自己組：

| 來源 | 做法 |
| --- | --- |
| 常聽歌手的新作 | 你的 top artists（近 4 週 / 6 個月 / 長期）、top tracks、最近收藏 → 逐一查近期發行 |
| 收藏後延伸 | 右滑的歌手會排到最前面，下一輪先找他們的其他新發行 |
| 同歌單的新歌 | 搜尋收錄你常聽歌手的公開歌單，歌單裡至少有 3 位你常聽的歌手才採用，取其中近期發行的歌 |
| 合作作品 | 常聽歌手「參與演出」的別人作品，用來帶出新歌手 |
| 廠牌 | 你收藏過的歌所屬廠牌，搜尋該廠牌近兩週新發行 |
| 曲風（選用） | 設定裡填風格關鍵字後啟用 |
| 全站新發行（預設關閉） | 設定裡開啟後，個人化來源都滑完才補位 |

同一張專輯只會出一首：Spotify 已不提供熱門度數字，所以用搜尋結果的排序（或被最多歌單收錄）來挑最受歡迎的那首。

卡片分數 = 來源基本分 × 該來源的收藏率 + 歌手權重 + 廠牌權重 + 新鮮度 + 少量隨機。
同一位（非原本常聽的）歌手被跳過 3 次且從未收藏，就不再出現。側邊選單「我的品味」可以看到目前學到的權重。

## 已知限制

- 播放：按播放鍵會讓歌在你的 Spotify App 上播整首（需要 Premium，且 App 要開著）；做不到時退回頁面上的嵌入式播放器，只能聽預覽片段。
- Personal tier 有每日 API 額度；程式有快取（歌手發行清單 12 小時）並序列化請求，額度用完時會顯示提示。
- 沒有曲風與熱門度資料可用，所以「探索」主要靠合作關係與廠牌。
