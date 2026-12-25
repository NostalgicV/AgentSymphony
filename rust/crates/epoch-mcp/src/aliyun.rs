use std::path::Path;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::process::Command;
use tokio::sync::Mutex;

use crate::{BoxFuture, McpHandler};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AliyunEnv {
    Prod,
    Test,
    Personal,
}

impl AliyunEnv {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_lowercase().as_str() {
            "prod" => Ok(Self::Prod),
            "test" => Ok(Self::Test),
            "personal" => Ok(Self::Personal),
            other => Err(format!(
                "未知的环境标识 --env {other}，仅支持 prod | test | personal"
            )),
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Prod => "prod",
            Self::Test => "test",
            Self::Personal => "personal",
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            Self::Prod => "阿里云 Workbench · 线上生产环境（严格只读）",
            Self::Test => "阿里云 Workbench · 开发/测试/Demo 环境（可读写配置）",
            Self::Personal => "阿里云 Workbench · 个人北京 VPS（可读写配置）",
        }
    }

    pub fn profile(self) -> &'static str {
        match self {
            Self::Prod | Self::Test => "default",
            Self::Personal => "personal",
        }
    }

    pub fn region(self) -> &'static str {
        match self {
            Self::Prod | Self::Test => "cn-shanghai",
            Self::Personal => "cn-beijing",
        }
    }

    pub fn product(self) -> &'static str {
        match self {
            Self::Prod | Self::Test => "ecs",
            Self::Personal => "swas",
        }
    }

    pub fn readonly(self) -> bool {
        matches!(self, Self::Prod)
    }

    pub fn matches_instance(self, inst: &InstanceInfo) -> bool {
        match self {
            Self::Prod => !is_test_or_dev_instance(inst),
            Self::Test => is_test_or_dev_instance(inst),
            Self::Personal => true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstanceInfo {
    pub instance_id: String,
    pub instance_name: String,
    pub status: String,
    pub region_id: String,
    pub private_ip: String,
    pub public_ip: String,
    pub instance_type: String,
    pub os_type: String,
}

pub fn is_test_or_dev_instance(inst: &InstanceInfo) -> bool {
    let ip = inst.private_ip.trim();
    let name = inst.instance_name.trim();
    if ip.starts_with("192.168.") {
        return true;
    }
    let low = name.to_lowercase();
    low.starts_with("测试") || low.starts_with("开发") || low.starts_with("demo")
}

pub fn resolve_workbench_binary(override_path: &str) -> String {
    if !override_path.is_empty() && Path::new(override_path).exists() {
        return override_path.to_string();
    }
    if let Ok(env_bin) = std::env::var("ALIYUN_WORKBENCH_BIN") {
        if !env_bin.is_empty() && Path::new(&env_bin).exists() {
            return env_bin;
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let candidate = Path::new(&local)
            .join("Programs")
            .join("workbench")
            .join("workbench.exe");
        if candidate.exists() {
            return candidate.to_string_lossy().to_string();
        }
    }
    "workbench".to_string()
}

fn catastrophic_regexes() -> &'static Vec<Regex> {
    static RES: OnceLock<Vec<Regex>> = OnceLock::new();
    RES.get_or_init(|| {
        [
            r"(?i)\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+){1,2}(?:/|/\*|~/?|\.\.)(?:\s|$)",
            r"(?i)\bmkfs(?:\.[a-z0-9]+)?\b",
            r"(?i)\bdd\b[^\n]*\bof=/dev/",
            r"(?i)\b(?:shutdown|reboot|poweroff|halt|init\s+[06])\b",
            r":\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:",
            r"(?i)\bchmod\s+-R\s+777\s+/(?:\s|$)",
            r"(?i)\biptables\s+(?:-F|--flush)\b",
        ]
        .iter()
        .map(|p| Regex::new(p).unwrap())
        .collect()
    })
}

pub fn assert_no_catastrophic_command(command: &str) -> Result<(), String> {
    let cmd = command.trim();
    if cmd.is_empty() {
        return Err("执行命令不能为空".into());
    }
    if cmd.chars().count() > 4000 {
        return Err("单次执行命令过长（上限 4000 字符）".into());
    }
    for re in catastrophic_regexes() {
        if re.is_match(cmd) {
            return Err(format!(
                "安全拦截：检测到高危破坏性命令（匹配规则 {}），已禁止执行",
                re.as_str()
            ));
        }
    }
    Ok(())
}

pub fn assert_readonly_linux_command(command: &str) -> Result<(), String> {
    static SAFE_ERR_REDIR: OnceLock<Regex> = OnceLock::new();
    static REDIR_OR_SUB: OnceLock<Regex> = OnceLock::new();
    static BLOCKED_RE: OnceLock<Regex> = OnceLock::new();
    static ALLOWED_BIN_RE: OnceLock<Regex> = OnceLock::new();
    static SPLIT_RE: OnceLock<Regex> = OnceLock::new();
    static SED_INPLACE: OnceLock<Regex> = OnceLock::new();
    static SYSTEMCTL_OK: OnceLock<Regex> = OnceLock::new();
    static DOCKER_OK: OnceLock<Regex> = OnceLock::new();
    static NGINX_OK: OnceLock<Regex> = OnceLock::new();
    static CRONTAB_OK: OnceLock<Regex> = OnceLock::new();
    static CURL_BAD: OnceLock<Regex> = OnceLock::new();
    static GIT_OK: OnceLock<Regex> = OnceLock::new();

    let cmd = command.trim();
    if cmd.is_empty() {
        return Err("执行命令不能为空".into());
    }
    if cmd.chars().count() > 2000 {
        return Err("只读命令过长（上限 2000 字符）".into());
    }

    let safe_err = SAFE_ERR_REDIR
        .get_or_init(|| Regex::new(r"\b2>(?:&1|/dev/null)\b").unwrap())
        .replace_all(cmd, "");
    if REDIR_OR_SUB
        .get_or_init(|| Regex::new(r"(?:>>?|`|<\(|\$\()").unwrap())
        .is_match(&safe_err)
    {
        return Err("线上只读安全拦截：禁止输出重定向（> / >>）或命令替换（` / $()）".into());
    }

    let blocked = BLOCKED_RE.get_or_init(|| {
        Regex::new(r"(?i)\b(?:rm|rmdir|mv|cp|mkdir|touch|tee|chmod|chown|chgrp|ln|dd|mkfs|mount|umount|kill|killall|pkill|reboot|shutdown|poweroff|halt|yum|dnf|apt|apt-get|pip|npm|crontab\s+-[er]|useradd|userdel|usermod|passwd|visudo|iptables\s+-(?:A|I|D|F|P|X)|firewall-cmd\s+--(?:add|remove|reload|permanent))\b").unwrap()
    });
    if blocked.is_match(cmd) {
        return Err("线上只读安全拦截：检测到写盘/变更/进程控制类命令，线上环境仅允许只读巡检".into());
    }

    let allowed = ALLOWED_BIN_RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:ls|ll|cat|head|tail|grep|egrep|fgrep|rg|zcat|zgrep|awk|cut|sort|uniq|wc|tr|find|stat|file|readlink|realpath|basename|dirname|pwd|cd|echo|printf|date|uptime|uname|hostname|whoami|id|df|du|free|vmstat|iostat|lscpu|lsblk|ps|top|ss|netstat|ip|ifconfig|lsof|which|whereis|md5sum|sha256sum|env|printenv|ulimit|dmesg|last|who|w|jps|jstat|jinfo|java|node|python3?|nginx|docker|systemctl|journalctl|crontab|sed|git|redis-cli|mysql|curl)\b").unwrap()
    });
    let splitter = SPLIT_RE.get_or_init(|| Regex::new(r"\s*(?:&&|\|\||;|\||\r?\n)\s*").unwrap());
    let segments: Vec<&str> = splitter
        .split(cmd)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if segments.is_empty() {
        return Err("执行命令不能为空".into());
    }

    for seg in segments {
        if !allowed.is_match(seg) {
            let preview: String = seg.chars().take(60).collect();
            return Err(format!(
                "线上只读安全拦截：命令片段「{preview}」不在只读巡检白名单内"
            ));
        }
        let low = seg.to_lowercase();
        if low.starts_with("sed")
            && SED_INPLACE
                .get_or_init(|| Regex::new(r"(?i)\s-i\b").unwrap())
                .is_match(seg)
        {
            return Err("线上只读安全拦截：禁止 sed -i 原地修改文件".into());
        }
        if low.starts_with("systemctl")
            && !SYSTEMCTL_OK
                .get_or_init(|| {
                    Regex::new(r"(?i)^systemctl\s+(?:status|is-active|is-enabled|list-units|list-unit-files|show|cat)\b").unwrap()
                })
                .is_match(seg)
        {
            return Err("线上只读安全拦截：systemctl 仅允许 status / is-active / list-units / show / cat".into());
        }
        if low.starts_with("docker")
            && !DOCKER_OK
                .get_or_init(|| {
                    Regex::new(r"(?i)^docker\s+(?:ps|images|logs|inspect|stats|info|version|network\s+ls|network\s+inspect|volume\s+ls|compose\s+ps|compose\s+logs)\b").unwrap()
                })
                .is_match(seg)
        {
            return Err("线上只读安全拦截：docker 仅允许 ps / images / logs / inspect / stats / info / version".into());
        }
        if low.starts_with("nginx")
            && !NGINX_OK
                .get_or_init(|| Regex::new(r"(?i)^nginx\s+(?:-[tvVT]|-s\s+status)\b").unwrap())
                .is_match(seg)
        {
            return Err("线上只读安全拦截：nginx 仅允许 -t / -T / -v / -V 只读检查".into());
        }
        if low.starts_with("crontab")
            && !CRONTAB_OK
                .get_or_init(|| Regex::new(r"(?i)^crontab\s+-l\b").unwrap())
                .is_match(seg)
        {
            return Err("线上只读安全拦截：crontab 仅允许 -l 查看".into());
        }
        if low.starts_with("curl")
            && CURL_BAD
                .get_or_init(|| {
                    Regex::new(r"(?i)\s(?:-X\s*(?:POST|PUT|DELETE|PATCH)|-d\b|--data|--upload-file|-F\b|-T\b|-o\b|-O\b)").unwrap()
                })
                .is_match(seg)
        {
            return Err("线上只读安全拦截：curl 仅允许只读 GET/HEAD 探活，禁止写请求或落盘".into());
        }
        if low.starts_with("git")
            && !GIT_OK
                .get_or_init(|| {
                    Regex::new(r"(?i)^git\s+(?:-C\s+\S+\s+)?(?:status|log|diff|show|branch|rev-parse)\b").unwrap()
                })
                .is_match(seg)
        {
            return Err("线上只读安全拦截：git 仅允许 status / log / diff / show / rev-parse".into());
        }
    }
    Ok(())
}

fn shell_quote(val: &str) -> String {
    format!("'{}'", val.replace('\'', "'\\''"))
}

fn cap_output(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        text.to_string()
    } else {
        let cut: String = text.chars().take(max_chars).collect();
        format!("{cut}\n\n…（输出已截断，原始共 {count} 字符）")
    }
}

struct CachedInstances {
    items: Vec<InstanceInfo>,
    fetched_at: Instant,
}

pub struct AliyunWorkbenchMcp {
    env: AliyunEnv,
    bin: String,
    cache: Arc<Mutex<Option<CachedInstances>>>,
}

impl AliyunWorkbenchMcp {
    pub fn new(env: AliyunEnv, bin_override: &str) -> Self {
        Self {
            env,
            bin: resolve_workbench_binary(bin_override),
            cache: Arc::new(Mutex::new(None)),
        }
    }

    async fn run_wb(&self, args: &[String], timeout_secs: u64) -> Result<(String, String), String> {
        let mut cmd = Command::new(&self.bin);
        cmd.args(args);
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let output = tokio::time::timeout(Duration::from_secs(timeout_secs), cmd.output())
            .await
            .map_err(|_| format!("workbench 命令超时 ({timeout_secs}s)"))?
            .map_err(|e| format!("无法执行 {}: {e}", self.bin))?;

        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if !output.status.success() && stdout.is_empty() {
            return Err(if stderr.is_empty() {
                format!("workbench exited with {}", output.status)
            } else {
                stderr
            });
        }
        Ok((stdout, stderr))
    }

    async fn list_scoped_instances(
        &self,
        force: bool,
        query: &str,
    ) -> Result<Vec<InstanceInfo>, String> {
        let list = {
            let guard = self.cache.lock().await;
            if !force {
                if let Some(c) = guard.as_ref() {
                    if c.fetched_at.elapsed() < Duration::from_secs(60) {
                        Some(c.items.clone())
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            }
        };

        let items = match list {
            Some(cached) => cached,
            None => {
                let args = vec![
                    "list".into(),
                    self.env.product().into(),
                    "-P".into(),
                    self.env.profile().into(),
                    "-r".into(),
                    self.env.region().into(),
                    "-o".into(),
                    "json".into(),
                ];
                let (stdout, _) = self.run_wb(&args, 20).await?;
                let parsed: Value = serde_json::from_str(if stdout.is_empty() { "{}" } else { &stdout })
                    .map_err(|e| format!("解析服务器列表 JSON 失败: {e}"))?;
                let raw = parsed
                    .get("instances")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let scoped: Vec<InstanceInfo> = raw
                    .into_iter()
                    .filter_map(|i| {
                        let id = i.get("instance_id")?.as_str()?.to_string();
                        let info = InstanceInfo {
                            instance_id: id,
                            instance_name: i.get("instance_name").and_then(|v| v.as_str()).unwrap_or("").into(),
                            status: i.get("status").and_then(|v| v.as_str()).unwrap_or("").into(),
                            region_id: i
                                .get("region_id")
                                .and_then(|v| v.as_str())
                                .unwrap_or(self.env.region())
                                .into(),
                            private_ip: i.get("private_ip").and_then(|v| v.as_str()).unwrap_or("").into(),
                            public_ip: i.get("public_ip").and_then(|v| v.as_str()).unwrap_or("").into(),
                            instance_type: i
                                .get("instance_type")
                                .or_else(|| i.get("plan_id"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .into(),
                            os_type: i.get("os_type").and_then(|v| v.as_str()).unwrap_or("linux").into(),
                        };
                        if self.env.matches_instance(&info) {
                            Some(info)
                        } else {
                            None
                        }
                    })
                    .collect();
                let mut guard = self.cache.lock().await;
                *guard = Some(CachedInstances {
                    items: scoped.clone(),
                    fetched_at: Instant::now(),
                });
                scoped
            }
        };

        let q = query.trim().to_lowercase();
        if q.is_empty() {
            Ok(items)
        } else {
            Ok(items
                .into_iter()
                .filter(|i| {
                    format!(
                        "{} {} {} {}",
                        i.instance_id, i.instance_name, i.private_ip, i.public_ip
                    )
                    .to_lowercase()
                    .contains(&q)
                })
                .collect())
        }
    }

    async fn resolve_allowed_instance(&self, target: &str) -> Result<InstanceInfo, String> {
        let clean = target.trim();
        if clean.is_empty() {
            return Err("必须指定目标服务器（instanceId、实例名称或内网 IP）".into());
        }
        let find_match = |list: &[InstanceInfo]| {
            list.iter()
                .find(|i| {
                    i.instance_id == clean
                        || i.instance_name == clean
                        || (!i.private_ip.is_empty() && i.private_ip == clean)
                        || (!i.public_ip.is_empty() && i.public_ip == clean)
                })
                .cloned()
        };

        let list = self.list_scoped_instances(false, "").await?;
        if let Some(m) = find_match(&list) {
            return Ok(m);
        }
        let fresh = self.list_scoped_instances(true, "").await?;
        if let Some(m) = find_match(&fresh) {
            return Ok(m);
        }
        Err(format!(
            "安全隔离拦截：目标「{clean}」不属于当前环境（{} / {}，共 {} 台授权服务器），拒绝访问",
            self.env.name(),
            self.env.region(),
            fresh.len()
        ))
    }
}

fn ok_text(text: String) -> Value {
    json!({ "content": [{ "type": "text", "text": text }] })
}

fn err_text(msg: String) -> Value {
    json!({ "isError": true, "content": [{ "type": "text", "text": msg }] })
}

impl McpHandler for AliyunWorkbenchMcp {
    fn server_info(&self) -> Value {
        json!({
            "name": format!("aliyun-workbench-{}", self.env.name()),
            "title": self.env.title(),
            "version": "1.0.0"
        })
    }

    fn list_tools(&self) -> Vec<Value> {
        let mut tools = vec![
            json!({
                "name": "wb_list_servers",
                "description": format!("列出当前授权环境（{}）下的全部阿里云服务器（含实例 ID、名称、内网/公网 IP、状态与规格）。", self.env.title()),
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "可选关键词，按实例名、实例 ID 或 IP 过滤" },
                        "refresh": { "type": "boolean", "description": "是否强制刷新缓存" }
                    }
                }
            }),
            json!({
                "name": "wb_read_remote_file",
                "description": "通过只读方式读取目标服务器上指定路径的文本文件（支持起止行号，自动限制返回体积防上下文膨胀）。",
                "inputSchema": {
                    "type": "object",
                    "required": ["instance", "remotePath"],
                    "properties": {
                        "instance": { "type": "string" },
                        "remotePath": { "type": "string" },
                        "startLine": { "type": "number" },
                        "endLine": { "type": "number" }
                    }
                }
            }),
        ];

        if self.env.readonly() {
            tools.push(json!({
                "name": "wb_exec_readonly",
                "description": "仅允许在线上授权服务器执行只读检查命令。严禁任何写盘、重启或变更操作。",
                "inputSchema": {
                    "type": "object",
                    "required": ["instance", "command"],
                    "properties": {
                        "instance": { "type": "string" },
                        "command": { "type": "string" },
                        "timeoutSec": { "type": "number" }
                    }
                }
            }));
        } else {
            tools.push(json!({
                "name": "wb_exec",
                "description": format!("在当前授权环境（{}）的服务器上执行非交互式 Linux 命令（已内置防毁灭性命令护栏）。", self.env.title()),
                "inputSchema": {
                    "type": "object",
                    "required": ["instance", "command"],
                    "properties": {
                        "instance": { "type": "string" },
                        "command": { "type": "string" },
                        "timeoutSec": { "type": "number" }
                    }
                }
            }));
            tools.push(json!({
                "name": "wb_upload_file",
                "description": "通过阿里云 Workbench OSS 通道将本机文件上传到授权服务器的指定路径。",
                "inputSchema": {
                    "type": "object",
                    "required": ["instance", "localPath", "remotePath"],
                    "properties": {
                        "instance": { "type": "string" },
                        "localPath": { "type": "string" },
                        "remotePath": { "type": "string" }
                    }
                }
            }));
            tools.push(json!({
                "name": "wb_download_file",
                "description": "通过阿里云 Workbench OSS 通道将远程文件下载到本机指定目录或文件路径。",
                "inputSchema": {
                    "type": "object",
                    "required": ["instance", "remotePath", "localPath"],
                    "properties": {
                        "instance": { "type": "string" },
                        "remotePath": { "type": "string" },
                        "localPath": { "type": "string" }
                    }
                }
            }));
        }
        tools
    }

    fn call_tool<'a>(&'a self, name: &'a str, args: Value) -> BoxFuture<'a, Value> {
        Box::pin(async move {
            match name {
                "wb_list_servers" => {
                    let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
                    let refresh = args.get("refresh").and_then(|v| v.as_bool()).unwrap_or(false);
                    match self.list_scoped_instances(refresh, query).await {
                        Ok(instances) => ok_text(
                            serde_json::to_string_pretty(&json!({
                                "env": self.env.name(),
                                "readonly": self.env.readonly(),
                                "region": self.env.region(),
                                "count": instances.len(),
                                "instances": instances
                            }))
                            .unwrap_or_default(),
                        ),
                        Err(e) => err_text(e),
                    }
                }
                "wb_read_remote_file" => {
                    let instance = args.get("instance").and_then(|v| v.as_str()).unwrap_or("");
                    let remote_path = args.get("remotePath").and_then(|v| v.as_str()).unwrap_or("").trim();
                    if !remote_path.starts_with('/') {
                        return err_text("远程文件路径必须是 Linux 绝对路径（以 / 开头）".into());
                    }
                    let start = args.get("startLine").and_then(|v| v.as_u64()).unwrap_or(1).max(1);
                    let end = args
                        .get("endLine")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(start + 199)
                        .clamp(start, start + 399);
                    let inst = match self.resolve_allowed_instance(instance).await {
                        Ok(i) => i,
                        Err(e) => return err_text(e),
                    };
                    let cmd = format!("sed -n '{start},{end}p' {}", shell_quote(remote_path));
                    let cli_args = vec![
                        "exec".into(),
                        "-P".into(),
                        self.env.profile().into(),
                        "-r".into(),
                        inst.region_id,
                        "--product".into(),
                        self.env.product().into(),
                        "--instance-id".into(),
                        inst.instance_id,
                        "--timeout".into(),
                        "30".into(),
                        "-c".into(),
                        cmd,
                        "-o".into(),
                        "json".into(),
                    ];
                    match self.run_wb(&cli_args, 40).await {
                        Ok((out, err)) => {
                            let body = if !out.is_empty() { out } else if !err.is_empty() { err } else { "（文件为空或无输出）".into() };
                            ok_text(cap_output(&body, 24000))
                        }
                        Err(e) => err_text(e),
                    }
                }
                "wb_exec_readonly" if self.env.readonly() => {
                    let instance = args.get("instance").and_then(|v| v.as_str()).unwrap_or("");
                    let command = args.get("command").and_then(|v| v.as_str()).unwrap_or("");
                    if let Err(e) = assert_readonly_linux_command(command) {
                        return err_text(e);
                    }
                    let inst = match self.resolve_allowed_instance(instance).await {
                        Ok(i) => i,
                        Err(e) => return err_text(e),
                    };
                    let t_sec = args.get("timeoutSec").and_then(|v| v.as_u64()).unwrap_or(30).clamp(5, 120);
                    let cli_args = vec![
                        "exec".into(),
                        "-P".into(),
                        self.env.profile().into(),
                        "-r".into(),
                        inst.region_id,
                        "--product".into(),
                        self.env.product().into(),
                        "--instance-id".into(),
                        inst.instance_id,
                        "--timeout".into(),
                        t_sec.to_string(),
                        "-c".into(),
                        command.into(),
                        "-o".into(),
                        "json".into(),
                    ];
                    match self.run_wb(&cli_args, t_sec + 15).await {
                        Ok((out, err)) => {
                            let body = if !out.is_empty() { out } else if !err.is_empty() { err } else { "（命令已执行，无输出）".into() };
                            ok_text(cap_output(&body, 24000))
                        }
                        Err(e) => err_text(e),
                    }
                }
                "wb_exec" if !self.env.readonly() => {
                    let instance = args.get("instance").and_then(|v| v.as_str()).unwrap_or("");
                    let command = args.get("command").and_then(|v| v.as_str()).unwrap_or("");
                    if let Err(e) = assert_no_catastrophic_command(command) {
                        return err_text(e);
                    }
                    let inst = match self.resolve_allowed_instance(instance).await {
                        Ok(i) => i,
                        Err(e) => return err_text(e),
                    };
                    let t_sec = args.get("timeoutSec").and_then(|v| v.as_u64()).unwrap_or(60).clamp(5, 300);
                    let cli_args = vec![
                        "exec".into(),
                        "-P".into(),
                        self.env.profile().into(),
                        "-r".into(),
                        inst.region_id,
                        "--product".into(),
                        self.env.product().into(),
                        "--instance-id".into(),
                        inst.instance_id,
                        "--timeout".into(),
                        t_sec.to_string(),
                        "-c".into(),
                        command.into(),
                        "-o".into(),
                        "json".into(),
                    ];
                    match self.run_wb(&cli_args, t_sec + 20).await {
                        Ok((out, err)) => {
                            let body = if !out.is_empty() { out } else if !err.is_empty() { err } else { "（命令已执行，无输出）".into() };
                            ok_text(cap_output(&body, 24000))
                        }
                        Err(e) => err_text(e),
                    }
                }
                "wb_upload_file" if !self.env.readonly() => {
                    let instance = args.get("instance").and_then(|v| v.as_str()).unwrap_or("");
                    let local_path = args.get("localPath").and_then(|v| v.as_str()).unwrap_or("");
                    let remote_path = args.get("remotePath").and_then(|v| v.as_str()).unwrap_or("");
                    if local_path.is_empty() || !Path::new(local_path).exists() {
                        return err_text(format!("本机文件不存在：{local_path}"));
                    }
                    let inst = match self.resolve_allowed_instance(instance).await {
                        Ok(i) => i,
                        Err(e) => return err_text(e),
                    };
                    let cli_args = vec![
                        "upload".into(),
                        local_path.into(),
                        remote_path.into(),
                        "-P".into(),
                        self.env.profile().into(),
                        "-r".into(),
                        inst.region_id,
                        "--product".into(),
                        self.env.product().into(),
                        "--instance-id".into(),
                        inst.instance_id,
                        "-f".into(),
                        "-o".into(),
                        "json".into(),
                    ];
                    match self.run_wb(&cli_args, 120).await {
                        Ok((out, err)) => {
                            let body = if !out.is_empty() { out } else if !err.is_empty() { err } else { "上传完成".into() };
                            ok_text(cap_output(&body, 24000))
                        }
                        Err(e) => err_text(e),
                    }
                }
                "wb_download_file" if !self.env.readonly() => {
                    let instance = args.get("instance").and_then(|v| v.as_str()).unwrap_or("");
                    let remote_path = args.get("remotePath").and_then(|v| v.as_str()).unwrap_or("");
                    let local_path = args.get("localPath").and_then(|v| v.as_str()).unwrap_or("");
                    let inst = match self.resolve_allowed_instance(instance).await {
                        Ok(i) => i,
                        Err(e) => return err_text(e),
                    };
                    let cli_args = vec![
                        "download".into(),
                        remote_path.into(),
                        local_path.into(),
                        "-P".into(),
                        self.env.profile().into(),
                        "-r".into(),
                        inst.region_id,
                        "--product".into(),
                        self.env.product().into(),
                        "--instance-id".into(),
                        inst.instance_id,
                        "-f".into(),
                        "-o".into(),
                        "json".into(),
                    ];
                    match self.run_wb(&cli_args, 120).await {
                        Ok((out, err)) => {
                            let body = if !out.is_empty() { out } else if !err.is_empty() { err } else { "下载完成".into() };
                            ok_text(cap_output(&body, 24000))
                        }
                        Err(e) => err_text(e),
                    }
                }
                other => err_text(format!("工具「{other}」在当前环境（{}）不可用", self.env.name())),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prod_readonly_and_catastrophic_guards_work() {
        assert!(assert_readonly_linux_command("ls -la /etc/nginx && nginx -t && docker ps").is_ok());
        assert!(assert_readonly_linux_command("systemctl status nginx 2>&1").is_ok());
        assert!(assert_readonly_linux_command("systemctl restart nginx").is_err());
        assert!(assert_readonly_linux_command("docker restart web").is_err());
        assert!(assert_readonly_linux_command("cat /etc/hosts > /tmp/x").is_err());
        assert!(assert_readonly_linux_command("sed -i 's/a/b/' /etc/nginx/nginx.conf").is_err());
        assert!(assert_readonly_linux_command("curl -X POST http://127.0.0.1/api").is_err());

        assert!(assert_no_catastrophic_command("systemctl restart nginx").is_ok());
        assert!(assert_no_catastrophic_command("rm -rf /").is_err());
        assert!(assert_no_catastrophic_command("mkfs.ext4 /dev/vdb").is_err());
        assert!(assert_no_catastrophic_command("shutdown -h now").is_err());
    }
}
