using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Threading;

class TaifexObservatoryLauncher
{
    private const string Url = "http://127.0.0.1:3888";
    private const string HealthUrl = "http://127.0.0.1:3888/api/health";

    private static bool IsServerRunning()
    {
        try
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(HealthUrl);
            req.Timeout = 1000;
            req.ReadWriteTimeout = 1000;
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            {
                return resp.StatusCode == HttpStatusCode.OK;
            }
        }
        catch
        {
            return false;
        }
    }

    private static void OpenBrowser()
    {
        Process.Start(new ProcessStartInfo
        {
            FileName = Url,
            UseShellExecute = true
        });
    }

    [STAThread]
    static void Main()
    {
        string baseDir = AppDomain.CurrentDomain.BaseDirectory;

        if (!IsServerRunning())
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = "node",
                    Arguments = "server/index.mjs",
                    WorkingDirectory = baseDir,
                    WindowStyle = ProcessWindowStyle.Minimized,
                    UseShellExecute = true
                };
                Process.Start(psi);
            }
            catch (Exception ex)
            {
                System.Windows.Forms.MessageBox.Show(
                    "無法啟動 Node.js 伺服器，請確認已安裝 Node.js。\n\n" + ex.Message,
                    "台指期點數跳動觀測站",
                    System.Windows.Forms.MessageBoxButtons.OK,
                    System.Windows.Forms.MessageBoxIcon.Error
                );
                return;
            }

            for (int i = 0; i < 30; i++)
            {
                Thread.Sleep(250);
                if (IsServerRunning()) break;
            }
        }

        OpenBrowser();
    }
}
