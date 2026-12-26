// Linked against the pinned Microsandbox agentd crate. The Linux container
// runtime has already assembled the rootfs, devices, private cgroup and netns.
use std::{
    env,
    error::Error,
    fs::{self, File, Permissions},
    io::{self, Write},
    net::{Ipv4Addr, SocketAddrV4},
    os::{fd::OwnedFd, unix::{fs::PermissionsExt, net::UnixStream as StdUnixStream}},
    process,
    sync::Arc,
};

use microsandbox_agentd::{
    AgentdConfig, AgentdError,
    agent::{self, BootConsoleState},
    clock,
};
use serde::Deserialize;
use tokio::{
    io::copy_bidirectional,
    net::{TcpListener, TcpStream, UnixListener, UnixStream},
    signal::unix::{signal, SignalKind},
    sync::Semaphore,
};

const CARRIER: &str = "/run/allrice-carrier";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ports {
    guest_address: Ipv4Addr,
    gateway: Option<SocketAddrV4>,
    web: Vec<u16>,
}

async fn outward(address: SocketAddrV4, capacity: Arc<Semaphore>) -> io::Result<()> {
    let listener = TcpListener::bind(address).await?;
    tokio::spawn(async move {
        while let Ok((mut tcp, _)) = listener.accept().await {
            let Ok(permit) = capacity.clone().try_acquire_owned() else { continue };
            tokio::spawn(async move {
                let _permit = permit;
                if let Ok(mut proxy) = UnixStream::connect(format!("{CARRIER}/host/egress.sock")).await {
                    let _ = copy_bidirectional(&mut tcp, &mut proxy).await;
                }
            });
        }
        process::exit(1);
    });
    Ok(())
}

async fn inward(address: SocketAddrV4, capacity: Arc<Semaphore>) -> io::Result<()> {
    let path = format!("{CARRIER}/guest/{}.sock", address.port());
    let listener = UnixListener::bind(&path)?;
    // The host directory above these sockets is accessible only to Worker.
    fs::set_permissions(path, Permissions::from_mode(0o666))?;
    tokio::spawn(async move {
        while let Ok((mut proxy, _)) = listener.accept().await {
            let Ok(permit) = capacity.clone().try_acquire_owned() else { continue };
            tokio::spawn(async move {
                let _permit = permit;
                if let Ok(mut tcp) = TcpStream::connect(address).await {
                    let _ = copy_bidirectional(&mut proxy, &mut tcp).await;
                }
            });
        }
        process::exit(1);
    });
    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    if process::id() != 1 {
        return Err("namespace agentd must own the guest PID namespace".into());
    }
    let ports: Ports = serde_json::from_str(&env::var("ALLRICE_CARRIER_PORTS")?)?;
    let group = "/sys/fs/cgroup/allrice-agent";
    fs::create_dir(group)?;
    fs::write(format!("{group}/cgroup.procs"), "1")?;
    let config = AgentdConfig::from_env()?;
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    runtime.block_on(async {
        let capacity = Arc::new(Semaphore::new(128));
        if let Some(gateway) = ports.gateway {
            outward(gateway, capacity.clone()).await?;
        }
        for port in ports.web {
            inward(SocketAddrV4::new(ports.guest_address, port), capacity.clone()).await?;
        }
        let mut stream = StdUnixStream::connect(format!("{CARRIER}/host/agent.sock"))?;
        // A private stream has a single Host owner. Reserve its entire ID range
        // using the upstream relay prologue, followed by agentd's real Ready.
        stream.write_all(&[0, 0, 0, 1, 255, 255, 255, 255])?;
        let fd = OwnedFd::from(stream);
        let mut terminate = signal(SignalKind::terminate())?;
        tokio::select! {
            result = agent::run(
                clock::boottime_ns(), 0, &config, File::from(fd), BootConsoleState::default(), None,
            ) => match result {
                Ok(()) | Err(AgentdError::Shutdown) => Ok(()),
                Err(error) => Err(Box::<dyn Error>::from(error)),
            },
            _ = terminate.recv() => Ok(()),
        }
    })
}
