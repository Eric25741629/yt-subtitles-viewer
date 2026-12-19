# YouTube 即時翻譯字幕（觀看版）

在 YouTube 影片頁顯示日文直播的繁體中文即時翻譯字幕。這個 Chrome / Edge 擴充功能只能觀看字幕，不會收音，也不能送出翻譯。

## 安裝

1. 到 [Releases](../../releases/latest) 下載 `yt-subtitles-viewer.zip` 並解壓縮。
2. 開啟 `chrome://extensions`（Edge 是 `edge://extensions`），打開「開發人員模式」。
3. 按「載入未封裝項目」，選解壓縮出來的 `yt-subtitles-viewer` 資料夾。資料夾之後要留著，刪掉擴充功能就會失效。

## 使用

- 打開有翻譯的 YouTube 影片，字幕浮動框會自動出現。沒有翻譯的影片不會顯示。
- 拖曳標題列可以移動，拉右下角可以調整大小，按「–」可以收合。
- 點工具列上的擴充功能圖示可以開啟或關閉字幕，關閉時圖示會顯示 `OFF`。

不想安裝的話，也可以直接開 `https://translate.infinite25741629.uk/yt/影片ID`。

## 隱私

- 字幕開啟時，你打開的每支 YouTube 影片的 ID 都會傳到字幕伺服器 `translate.infinite25741629.uk`，用來查詢有沒有字幕。伺服器也會看到你的 IP 位址，以及字幕在你畫面上出現的時間（用來計算延遲）。
- 關閉字幕（圖示顯示 `OFF`）後，不會再傳送影片 ID。
- 不會傳送你的 YouTube 帳號、留言或影片聲音。

## 授權與來源

GNU AGPL v3.0，見 [LICENSE](LICENSE)。修改自 [g0v/OpenTransLive](https://github.com/g0v/OpenTransLive) 的瀏覽器擴充功能，2026-12-19 改為只能觀看的版本。
