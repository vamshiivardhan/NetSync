# NetSync

NetSync runs a download dashboard on your Mac. Save a file to the Mac, or send a direct file link, magnet link, or link ending in `.torrent` to a Codespace for transfer into Google Drive.

## Run the Mac dashboard

To run both the dashboard and transfer worker on your Mac, use `bash local/start.sh --all-local`. Open **http://127.0.0.1:5001**. The worker listens on loopback port 5002 and uses a temporary access token. Both processes stop with Control-C. **This Mac** saves direct downloads locally. **Google Drive via this Mac** processes direct links, magnets, and torrent links locally and uploads the result using your Mac’s configured rclone remote. Opening the Drive tab also uses that remote.

To use a Codespace for the worker, start just the Mac dashboard from the project folder:

```sh
bash local/start.sh
```

Open **http://127.0.0.1:5001**. The launcher needs Python 3.10 or newer. It installs the dashboard's Python packages in `local/.venv`. Press Control-C in that terminal to quit.

- **This Mac** saves a direct HTTP(S) file under `~/Downloads/NetSync/<job ID>/`. Start NetMerge with your desired adapters to distribute connections. Files of at least 1 MiB use eight connections when the source supports byte ranges and provides a strong ETag, a value that identifies the exact version of a file. Other sources use a single stream.
- **Google Drive** lists the contents of your configured destination folder. Select **Open** to browse and **Save to Mac** to download a private file through rclone. Install rclone on the Mac and configure the Google Drive connection with `rclone config`. Create the destination folder in Drive before browsing it.
- **Google Drive via cloud** asks the worker to queue a download. If it is asleep, the Mac requests a GitHub Actions run and waits for the worker before sending the job. **Wake cloud** starts the worker separately.

## Connect the cloud worker

1. Put the project, including the workflow, on the repository's default branch. Create or rebuild a Codespace with this configuration. The workflow runs the copy of NetSync in that Codespace, so keep its checkout up to date.
2. In repository **Settings → Secrets and variables → Actions**, set `CODESPACE_NAME` to that Codespace's name and `GH_TOKEN` to a GitHub token with access to start, SSH into, and stop it. On the Mac, sign in with `gh auth login` using an account allowed to run the workflow. The project folder needs a Git remote pointing to that repository.
3. Set `NGROK_AUTHTOKEN`, `NGROK_DOMAIN`, `RCLONE_REMOTE`, `RCLONE_DEST_FOLDER`, and optionally `MAX_CONCURRENT_TORRENT_BYTES` in the Codespace environment. Configure rclone for Google Drive there as well. Use the same remote and destination folder on the Mac. The local `.env` stays on the Mac.
4. Generate one private token with `python3 -c 'import secrets; print(secrets.token_urlsafe(32))'` in your own terminal. Set `NETSYNC_API_TOKEN` to that value in both the Mac's `.env` and the Codespace's secrets. Set `NGROK_DOMAIN` to the same hostname in both places. Keep tokens out of chat and out of Git. Restart running processes after changing settings.

The cloud worker handles one job at a time. It downloads to temporary storage, uploads into a separate job folder in Drive, and removes the local working files when the job ends. The byte limit defaults to 5 GB, and the worker also reserves 512 MiB of free disk at admission. Five minutes after the queue becomes idle, the server exits and the workflow requests Codespace shutdown. The workflow also has a 330-minute service time limit.

The transfer list belongs to the running process. Restarting it resets the queue and history. Completed files stay on disk or in Drive.

[NetMerge](https://github.com/net-merge/net-merge) · [rclone Google Drive setup](https://rclone.org/drive/) · [GitHub Codespaces SSH](https://cli.github.com/manual/gh_codespace_ssh)
