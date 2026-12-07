using System;
using System.Collections.Generic;
using System.Globalization;

namespace AgentHubNotch
{
    public class InboxKpis
    {
        public int waitingForYou;
        public int runningNow;
        public int deliveredToday;
        public int commitsToday;
        public int servicesDown;
        public int? alertsTotal;
        public int realHeals7d;
        public long todayTokens;
        public double cacheHitRate30d;
    }

    public class InboxRuntimePill
    {
        public string id;
        public string name;
        public string health;
        public int runningSessions;
        public int recentErrors1h;
        public string summary;

        public string ShortName
        {
            get
            {
                if (id == "agy") return "AGY";
                if (id == "codex") return "Codex";
                if (id == "claude") return "Claude";
                if (id == "orca") return "Orca";
                if (id == "botmux") return "Botmux";
                if (id == "cc-connect") return "cc";
                return string.IsNullOrEmpty(id) ? "?" : id;
            }
        }
    }

    public class InboxHostPill
    {
        public string id;
        public string label;
        public bool isLocal;
        public string status;
        public int runningSessions;
        public int waitingSessions;
        public string gpuSummary;
    }

    public class InboxActionItem
    {
        public string id;
        public string bucket;
        public string kind;
        public string priority;
        public string runtime;
        public string hostId;
        public string hostLabel;
        public string title;
        public string summary;
        public string workspacePath;
        public string repoName;
        public string gitBranch;
        public string gitChangeSummary;
        public string model;
        public long tokensUsed;
        public string timestamp;
        public int? durationSec;
        public string sessionId;
        public string taskId;
        public string healActionId;
        public string runId;
        public string resumeCommand;
        public string openApp;
        public bool acked;

        public bool IsRemote
        {
            get { return !string.IsNullOrEmpty(hostId) && hostId != "local"; }
        }

        public string RuntimeLabel
        {
            get
            {
                if (runtime == "agy") return "AGY";
                if (runtime == "codex") return "Codex";
                if (runtime == "claude") return "Claude";
                if (runtime == "orca") return "Orca";
                if (runtime == "botmux") return "Botmux";
                if (runtime == "cc-connect") return "cc";
                if (runtime == "system") return "系统";
                return string.IsNullOrEmpty(runtime) ? "AGENT" : runtime.ToUpperInvariant();
            }
        }

        public string BucketLabel
        {
            get
            {
                if (bucket == "p0_alert") return "异常";
                if (bucket == "p1_waiting") return "等拍板";
                if (bucket == "p2_delivered") return "刚完工";
                if (bucket == "p3_running") return "在跑";
                return bucket ?? "";
            }
        }
    }

    public class ActionInboxSnapshot
    {
        public string generatedAt;
        public InboxKpis kpis;
        public List<InboxRuntimePill> runtimes;
        public List<InboxHostPill> hosts;
        public List<InboxActionItem> items;
        public int ackedCount;
        public string lastWatchdogRunAt;
        public string lastDigestPushedDate;
        public string lastDigestPushedAt;
        public bool killSwitch;
    }

    public class DigestMetrics
    {
        public int activeSessionsToday;
        public int completedSessionsToday;
        public int commitsToday;
        public int reposTouched;
        public int tasksDoneToday;
        public int pendingHumanCount;
        public int servicesDownCount;
        public int realHealsToday;
        public long todayTokens;
        public double todayEstimatedCostUsd;
        public double cacheHitRate30d;
    }

    public class DigestHighlight
    {
        public string id;
        public string runtime;
        public string title;
        public string status;
        public string conclusion;
        public long tokensUsed;
        public string lastActivityAt;
    }

    public class DigestUnresolved
    {
        public string kind;
        public string title;
        public string reason;
        public string runtime;
    }

    public class DailyDigestReport
    {
        public string date;
        public string generatedAt;
        public string pushedAt;
        public string headline;
        public DigestMetrics metrics;
        public List<DigestHighlight> highlights;
        public List<DigestUnresolved> unresolved;
        public string markdownBody;
    }

    public class NotchSettings
    {
        public string dockEdge = "top";
        public double edgeRatio = 0.5;
        public double offsetX;
        public bool autoHideFullscreen = true;
    }

    public static class FormatHelpers
    {
        public static string RelativeTime(string iso)
        {
            if (string.IsNullOrEmpty(iso)) return "";
            DateTime dt;
            if (!DateTime.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out dt))
            {
                return "";
            }
            TimeSpan diff = DateTime.UtcNow - dt;
            int sec = (int)Math.Max(0, diff.TotalSeconds);
            if (sec < 60) return "刚刚";
            if (sec < 3600) return string.Format("{0}m 前", sec / 60);
            if (sec < 86400) return string.Format("{0}h 前", sec / 3600);
            return string.Format("{0}d 前", sec / 86400);
        }

        public static string CompactTokens(long n)
        {
            if (n <= 0) return "0";
            if (n >= 1000000000L) return string.Format(CultureInfo.InvariantCulture, "{0:0.00}B", n / 1000000000.0);
            if (n >= 1000000L) return string.Format(CultureInfo.InvariantCulture, "{0:0.0}M", n / 1000000.0);
            if (n >= 1000L) return string.Format(CultureInfo.InvariantCulture, "{0:0}K", n / 1000.0);
            return n.ToString(CultureInfo.InvariantCulture);
        }
    }
}
