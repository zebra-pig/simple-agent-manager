import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "split-view"))
from server import make_server

server, _ = make_server(int(sys.argv[2]))
pathlib.Path(sys.argv[3]).write_text(str(server.server_port))
server.serve_forever()
