import {compareSnapshots, maxBackupBytes} from "./analytics.mjs";

const root = "https://www.googleapis.com/drive/v3/";
const scope = "https://www.googleapis.com/auth/drive.readonly";
export const defaultFolder = "Wallet-Backups";

export function folderId(value) {
  const clean = value.trim();
  if (!clean) return "";
  if (/^[A-Za-z0-9_-]+$/.test(clean)) return clean;
  try {
    const url = new URL(clean);
    const match = /\/folders\/([A-Za-z0-9_-]+)/.exec(url.pathname);
    if (url.protocol === "https:" && url.hostname === "drive.google.com" && match) return match[1];
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  throw new Error("Укажи ссылку на папку Google Drive или её ID.");
}

export function googleToken(clientId, {silent = false} = {}) {
  return new Promise((resolve, reject) => {
    const oauth = window.google?.accounts?.oauth2;
    if (!oauth) {
      reject(new Error("Google пока не загрузился. Повтори вход через несколько секунд."));
      return;
    }
    let timer;
    const fail = (message, code) => {
      clearTimeout(timer);
      const error = new Error(message);
      error.code = code;
      reject(error);
    };
    const tokenClient = oauth.initTokenClient({
      client_id: clientId,
      scope,
      include_granted_scopes: false,
      callback(response) {
        if (response.error || !response.access_token || !oauth.hasGrantedAllScopes(response, scope)) {
          fail("Google не выдал разрешение на чтение файлов. Проверь настройки OAuth и повтори вход.");
          return;
        }
        clearTimeout(timer);
        resolve({value: response.access_token, expiresAt: Date.now() + Math.max(0, +response.expires_in - 15) * 1000});
      },
      error_callback(error) {
        fail(error.type === "popup_failed_to_open"
          ? "Браузер заблокировал окно входа. Разреши всплывающее окно для этой страницы."
          : "Вход в Google Drive прерван.", error.type);
      },
    });
    if (silent) timer = setTimeout(() => fail("Google просит подтвердить вход."), 7000);
    try {
      tokenClient.requestAccessToken({prompt: silent ? "none" : ""});
    } catch (error) {
      fail(error.message);
    }
  });
}

async function driveFetch(path, parameters, token, signal) {
  const url = new URL(path, root);
  url.search = new URLSearchParams(parameters);
  const response = await fetch(url, {
    headers: {Authorization: "Bearer " + token},
    cache: "no-store",
    signal,
  });
  if (response.ok) return response;
  const error = new Error(
    response.status === 401 ? "Вход в Google Drive истёк. Подключись снова."
      : response.status === 403 ? "Google не разрешил чтение. Проверь Drive API и доступ к папке."
      : response.status === 404 ? "Файл или папка больше недоступны на Google Drive."
      : "Google Drive временно недоступен. Повтори обновление.",
  );
  error.status = response.status;
  throw error;
}

async function listFiles(q, fields, token, signal) {
  const files = [];
  let pageToken;
  do {
    const params = {q, pageSize: 100, fields: "nextPageToken,incompleteSearch,files(" + fields + ")"};
    if (pageToken) params.pageToken = pageToken;
    const result = await (await driveFetch("files", params, token, signal)).json();
    if (result.incompleteSearch) throw new Error("Поиск Google Drive не завершён. Повтори загрузку.");
    files.push(...(result.files || []));
    pageToken = result.nextPageToken;
  } while (pageToken);
  return files;
}

export async function newestBackup(token, selectedFolder, signal) {
  let id = selectedFolder;
  if (!id) {
    const folders = await listFiles(
      "trashed = false and 'root' in parents and mimeType = 'application/vnd.google-apps.folder' and name = '" + defaultFolder + "'",
      "id", token, signal,
    );
    if (folders.length !== 1) {
      throw new Error(folders.length ? "Найдено несколько папок Wallet-Backups. Укажи ссылку в настройках."
        : "В «Моём диске» нет папки Wallet-Backups. Проверь аккаунт или укажи ссылку на папку.");
    }
    id = folders[0].id;
  }
  const query = "trashed = false and '" + id + "' in parents and (mimeType = 'application/x-sqlite3' or name contains '.wallet')";
  const files = await listFiles(query, "id,name,modifiedTime,size", token, signal);
  const newest = files.filter(file => /\.wallet$/i.test(file.name)).sort(compareSnapshots)[0];
  if (!newest) throw new Error("В папке Google Drive нет файлов .wallet.");
  if (+newest.size > maxBackupBytes) throw new Error("Свежий бэкап больше 32 МБ.");
  return newest;
}

export async function downloadBackup(token, fileId, signal) {
  const response = await driveFetch("files/" + encodeURIComponent(fileId), {alt: "media"}, token, signal);
  if (+response.headers.get("Content-Length") > maxBackupBytes) throw new Error("Свежий бэкап больше 32 МБ.");
  return response.arrayBuffer();
}
